import {
  Injectable,
  NotFoundException,
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RecoveryRequestEntity, RecoveryStatus } from './recovery.entity';
import { CreateRecoveryRequestDto } from './recovery.dto';
import { User } from '../user/user.entity';
import { InvestorProfile } from '../investor/investor.entity';
import { BlockchainService } from '../blockchain/blockchain.service';
import { StorageService } from '../storage/storage.service';
import { ethers } from 'ethers';
import { Ownership } from '../ownership/ownership.entity';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

export interface AdminRecoveryRequestItem extends Omit<
  RecoveryRequestEntity,
  'user'
> {
  investorProfileId: string;
  user: {
    id: string;
    name?: string;
    email?: string;
  };
}

@Injectable()
export class RecoveryService {
  private readonly logger = new Logger(RecoveryService.name);

  constructor(
    @InjectRepository(RecoveryRequestEntity)
    private readonly recoveryRepo: Repository<RecoveryRequestEntity>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly blockchainService: BlockchainService,
    private readonly storageService: StorageService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async createRequest(
    userId: string,
    dto: CreateRecoveryRequestDto,
  ): Promise<RecoveryRequestEntity> {
    const user = await this.userRepo.findOne({ where: { id: userId } });

    const currentWallet =
      user?.walletAddress ||
      (dto.oldWallet && dto.oldWallet !== 'dummy' ? dto.oldWallet : '');
    if (!currentWallet || !ethers.isAddress(currentWallet)) {
      throw new BadRequestException(
        'No valid active wallet found to recover from.',
      );
    }

    const targetWallet =
      dto.newWallet &&
      dto.newWallet !== 'dummy' &&
      ethers.isAddress(dto.newWallet)
        ? ethers.getAddress(dto.newWallet)
        : '';

    const recovery = this.recoveryRepo.create({
      userId,
      oldWallet: ethers.getAddress(currentWallet),
      newWallet: targetWallet,
      reason: dto.reason || 'Loss of device/privy access',
      documentUrls: [],
      status: RecoveryStatus.PENDING_DOCUMENTS,
    });
    const savedRecovery = await this.recoveryRepo.save(recovery);

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'recovery.created',
        {
          title: 'Wallet Recovery Initiated',
          message:
            'Your wallet recovery request has been logged. Please submit your verification documents.',
          requestId: savedRecovery.id,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send recovery creation notification: ${this.formatError(err)}`,
      );
    }

    return savedRecovery;
  }

  async approveAndExecute(
    requestId: string,
    tokenAddress: string,
    amount: string,
  ): Promise<RecoveryRequestEntity> {
    const request = await this.recoveryRepo.findOne({
      where: { id: requestId },
    });
    if (!request) throw new NotFoundException('Recovery request not found');

    if (request.status === RecoveryStatus.COMPLETED) {
      return request;
    }

    if (
      request.status !== RecoveryStatus.PENDING_DOCUMENTS &&
      request.status !== RecoveryStatus.UNDER_REVIEW &&
      request.status !== RecoveryStatus.APPROVED &&
      request.status !== RecoveryStatus.PROCESSING_BLOCKCHAIN
    ) {
      throw new BadRequestException(
        `Request cannot be executed from status ${request.status}`,
      );
    }

    const user = await this.userRepo.findOne({ where: { id: request.userId } });
    if (!user || !user.privyUserId) {
      throw new BadRequestException(
        'User record or associated Privy ID not found for wallet provisioning.',
      );
    }

    const newWallet =
      request.newWallet &&
      request.newWallet !== 'dummy' &&
      ethers.isAddress(request.newWallet)
        ? ethers.getAddress(request.newWallet)
        : ethers.getAddress(
            await this.blockchainService.generateEmbeddedWalletForUser(
              user.privyUserId,
            ),
          );

    request.newWallet = newWallet;
    request.status = RecoveryStatus.APPROVED;
    await this.recoveryRepo.save(request);

    const txHashes: string[] = [];

    try {
      request.status = RecoveryStatus.PROCESSING_BLOCKCHAIN;
      await this.recoveryRepo.save(request);

      await this.blockchainService.ensureWalletWhitelisted(newWallet);

      if (
        tokenAddress &&
        tokenAddress !== ethers.ZeroAddress &&
        tokenAddress !== '0x_default_token'
      ) {
        const resolvedAmount =
          !amount || amount === '0'
            ? await this.blockchainService.getAssetTokenBalance(
                tokenAddress,
                request.oldWallet,
              )
            : amount;

        if (BigInt(resolvedAmount) <= 0n) {
          throw new BadRequestException(
            'Old wallet has zero balance for the specified token.',
          );
        }

        const hash = await this.blockchainService.executeWalletRecovery(
          tokenAddress,
          request.oldWallet,
          newWallet,
          resolvedAmount,
        );
        txHashes.push(hash);
      } else {
        const investorProfile = await this.userRepo.manager
          .getRepository(InvestorProfile)
          .findOne({ where: { user: { id: request.userId } } });

        if (!investorProfile) {
          throw new BadRequestException(
            'No investor profile found for this user to locate asset ownerships.',
          );
        }

        const ownerships = await this.userRepo.manager
          .getRepository(Ownership)
          .find({
            where: { investorId: investorProfile.id },
            relations: ['asset', 'product'],
          });

        if (!ownerships || ownerships.length === 0) {
          throw new BadRequestException(
            'No asset ownership records found for this investor.',
          );
        }

        const tokenAddresses = new Set<string>();
        for (const ownership of ownerships) {
          const ownershipWithAsset = ownership as Ownership & {
            asset?: { tokenAddress?: string };
            product?: { tokenAddress?: string };
          };
          const addr =
            ownershipWithAsset.product?.tokenAddress ||
            ownershipWithAsset.asset?.tokenAddress;
          if (addr && ethers.isAddress(addr)) {
            tokenAddresses.add(ethers.getAddress(addr));
          }
        }

        for (const resolvedTokenAddress of tokenAddresses) {
          const tokenBalance =
            await this.blockchainService.getAssetTokenBalance(
              resolvedTokenAddress,
              request.oldWallet,
            );

          if (BigInt(tokenBalance) > 0n) {
            const hash = await this.blockchainService.executeWalletRecovery(
              resolvedTokenAddress,
              request.oldWallet,
              newWallet,
              tokenBalance,
            );
            txHashes.push(hash);
          }
        }

        if (txHashes.length === 0) {
          throw new BadRequestException(
            'Found ownership records, but all token balances in the old wallet were zero.',
          );
        }
      }

      await this.userRepo.update(
        { id: request.userId },
        { walletAddress: newWallet },
      );

      request.txHash = txHashes.join(',');
      request.status = RecoveryStatus.COMPLETED;
      request.completedAt = new Date();
      const savedRequest = await this.recoveryRepo.save(request);

      try {
        await this.notificationOrchestrator.buildAndSave(
          request.userId,
          'recovery.completed',
          {
            title: 'Wallet Recovery Successful',
            message:
              'Your wallet has been successfully recovered and assets have been transferred to your new address.',
            requestId: request.id,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send recovery success notification: ${this.formatError(err)}`,
        );
      }

      return savedRequest;
    } catch (error: unknown) {
      const errorMessage = this.formatError(error);
      if (txHashes.length > 0) {
        request.txHash = txHashes.join(',');
      }
      request.status = RecoveryStatus.APPROVED;
      await this.recoveryRepo.save(request);

      try {
        await this.notificationOrchestrator.buildAndSave(
          request.userId,
          'recovery.failed',
          {
            title: 'Wallet Recovery Execution Interrupted',
            message: `On-chain recovery execution failed: ${errorMessage}`,
            requestId: request.id,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send recovery failure notification: ${this.formatError(err)}`,
        );
      }

      throw new BadRequestException(
        `On-chain recovery execution failed: ${errorMessage}`,
      );
    }
  }

  async getRequestsByUser(userId: string): Promise<RecoveryRequestEntity[]> {
    return this.recoveryRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  async getAllRequestsForAdmin(): Promise<AdminRecoveryRequestItem[]> {
    const requests = await this.recoveryRepo.find({
      order: { createdAt: 'DESC' },
    });

    return Promise.all(
      requests.map(async (req): Promise<AdminRecoveryRequestItem> => {
        let investorProfileId: string | null = null;
        let user: { id: string; name?: string; email?: string } | null = null;

        if (req.userId) {
          user = await this.userRepo.findOne({
            where: { id: req.userId },
            select: ['id', 'name', 'email'],
          });

          const investorProfile = await this.userRepo.manager
            .getRepository(InvestorProfile)
            .findOne({
              where: { user: { id: req.userId } },
              select: ['id'],
            });

          if (investorProfile) {
            investorProfileId = investorProfile.id;
          }
        }

        return {
          ...req,
          investorProfileId: investorProfileId || req.userId,
          user: user || { id: req.userId, name: 'Unknown', email: '' },
        };
      }),
    );
  }

  async submitVerification(
    userId: string,
    data: {
      requestId: string;
      documentType: string;
      documentFile?: Express.Multer.File | null;
      selfieFile?: Express.Multer.File | null;
      phoneOtp?: string;
      emailOtp?: string;
    },
  ) {
    const request = await this.recoveryRepo.findOne({
      where: { id: data.requestId, userId },
    });

    if (!request) {
      throw new NotFoundException('Recovery request not found');
    }

    let documentUrl: string | null = null;
    let selfieUrl: string | null = null;

    try {
      if (data.documentFile) {
        documentUrl = await this.storageService.uploadFile(
          data.documentFile,
          'recovery/documents',
        );
      }
      if (data.selfieFile) {
        selfieUrl = await this.storageService.uploadFile(
          data.selfieFile,
          'recovery/selfies',
        );
      }
    } catch (error: unknown) {
      this.logger.error(
        `Recovery S3 Upload Failed: ${this.formatError(error)}`,
      );
      throw new InternalServerErrorException(
        'Failed to upload verification files.',
      );
    }

    request.status = RecoveryStatus.UNDER_REVIEW;

    const uploadedFiles = [documentUrl, selfieUrl].filter(
      (url): url is string => Boolean(url),
    );
    request.documentUrls = uploadedFiles;

    await this.recoveryRepo.save(request);

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'recovery.submitted',
        {
          title: 'Recovery Documents Submitted',
          message:
            'Your verification package has been uploaded and is now under review by administrators.',
          requestId: request.id,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send recovery submission notification: ${this.formatError(err)}`,
      );
    }

    return {
      success: true,
      message:
        'Verification package successfully processed and submitted for review.',
      status: RecoveryStatus.UNDER_REVIEW,
    };
  }
}
