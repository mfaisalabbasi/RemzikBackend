import {
  Injectable,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { ethers } from 'ethers';
import { Mutex } from 'async-mutex';
import { Dispute } from './dispute.entity';
import { CreateDisputeDto } from './dto/create-dispute.dto';
import { DisputeStatus, DisputeType } from './dispute.enums';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';
import { EscrowService } from '../escrow/escrow.service';
import { AuditService } from 'src/audit/audit.service';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { OwnershipService } from '../ownership/ownership.service';
import { Trade } from '../secondary-market/trade/trade.entity';
import { SecondaryMarketListing } from '../secondary-market/listing/listing.entity';
import { ListingStatus } from '../secondary-market/listing/enums/listing-status.enum';
import { BlockchainService } from '../blockchain/blockchain.service';
import { TradeStatus } from 'src/secondary-market/trade/enums/trade-status.enum';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

type TradeWithOptionalProduct = Omit<Trade, 'productId'> & {
  productId?: string | null;
};

const TERMINAL_STATUSES = [
  DisputeStatus.RESOLVED_FAVOR_BUYER,
  DisputeStatus.RESOLVED_FAVOR_SELLER,
  DisputeStatus.REJECTED,
];

@Injectable()
export class DisputeService {
  private readonly logger = new Logger(DisputeService.name);
  private readonly disputeMutex = new Mutex();

  constructor(
    @InjectRepository(Dispute)
    private readonly disputeRepo: Repository<Dispute>,
    @InjectRepository(Trade)
    private readonly tradeRepo: Repository<Trade>,
    private readonly escrowService: EscrowService,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
    private readonly ownershipService: OwnershipService,
    private readonly blockchainService: BlockchainService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private isPgUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: string; driverError?: { code?: string } };
    return e.code === '23505' || e.driverError?.code === '23505';
  }

  async createDispute(userId: string, dto: CreateDisputeDto): Promise<Dispute> {
    let savedDispute: Dispute;
    try {
      savedDispute = await this.dataSource.transaction(async (manager) => {
        const existingDispute = await manager.findOne(Dispute, {
          where: { referenceId: dto.referenceId },
          lock: { mode: 'pessimistic_write' },
        });

        if (existingDispute) {
          throw new BadRequestException(
            `Arbitration already exists for this transaction (Status: ${existingDispute.status}).`,
          );
        }

        const dispute = manager.create(Dispute, {
          userId,
          referenceId: dto.referenceId,
          type: dto.type,
          reason: dto.reason,
          status: DisputeStatus.OPEN,
        });

        const saved = await manager.save(dispute);

        if (
          dto.type === DisputeType.TRADE ||
          dto.type === DisputeType.SECONDARY_TRADE
        ) {
          try {
            await this.escrowService.disputeEscrow(dto.referenceId, manager);
            await manager.update(Trade, dto.referenceId, {
              status: TradeStatus.DISPUTED,
            });
          } catch (e: unknown) {
            throw new BadRequestException(
              `Financial link failed: ${this.formatError(e)}`,
            );
          }
        }

        await this.auditService.log(
          {
            adminId: userId,
            targetId: saved.id,
            action: AdminAction.DISPUTE_OPENED,
            reason: `System-level freeze initiated for ${dto.type} ID: ${dto.referenceId}`,
          },
          manager,
        );

        return saved;
      });
    } catch (err: unknown) {
      if (this.isPgUniqueViolation(err)) {
        throw new BadRequestException(
          'Arbitration already exists for this transaction.',
        );
      }
      throw err;
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'dispute.created',
        {
          title: 'Dispute Case Opened',
          message: `Your dispute for ${dto.type} reference (${dto.referenceId}) has been initiated and is under review.`,
          referenceId: dto.referenceId,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send dispute creation notification: ${this.formatError(err)}`,
      );
    }

    return savedDispute;
  }

  async resolveDispute(
    disputeId: string,
    adminId: string,
    dto: ResolveDisputeDto,
  ): Promise<Dispute> {
    return await this.disputeMutex.runExclusive(async () => {
      const dispute = await this.disputeRepo.findOne({
        where: { id: disputeId },
      });
      if (!dispute) throw new NotFoundException('Dispute record not found');

      if (TERMINAL_STATUSES.includes(dispute.status)) {
        throw new BadRequestException(
          'Dispute has already reached a terminal state',
        );
      }

      const isTradeDispute =
        dispute.type === DisputeType.TRADE ||
        dispute.type === DisputeType.SECONDARY_TRADE;

      let txReceipt: ethers.TransactionReceipt | undefined;
      let txHash: string | null = null;

      if (
        isTradeDispute &&
        dto.status === DisputeStatus.RESOLVED_FAVOR_SELLER
      ) {
        const trade = await this.tradeRepo.findOne({
          where: { id: dispute.referenceId },
          relations: [
            'seller',
            'seller.user',
            'buyer',
            'buyer.user',
            'asset',
            'asset.products',
            'listing',
          ],
        });

        if (!trade) {
          throw new BadRequestException('Trade not found');
        }

        const sellerAddr = trade.seller?.user?.walletAddress;
        const buyerAddr = trade.buyer?.user?.walletAddress;

        if (!sellerAddr || !buyerAddr) {
          throw new BadRequestException(
            'Trade participants lack valid wallet addresses.',
          );
        }

        const tokenAddress =
          trade.listing?.tokenAddress ||
          trade.asset?.products?.find((p) => p.id === trade.productId)
            ?.tokenAddress;
        const tokenDecimals = tokenAddress
          ? await this.blockchainService
              .getTokenDecimals(tokenAddress)
              .catch(() => 18)
          : 18;
        const scaledUnitsRaw = ethers
          .parseUnits(Number(trade.units).toString(), tokenDecimals)
          .toString();

        this.logger.log(
          `Initiating on-chain settlement for listingId=${String(trade.listingId)}, units=${trade.units}, scaled=${scaledUnitsRaw}`,
        );

        try {
          const receipt = await this.blockchainService.settleTrade(
            String(trade.listingId),
            sellerAddr,
            buyerAddr,
            scaledUnitsRaw,
            trade.id,
          );
          if (!receipt || receipt.status !== 1) {
            throw new BadRequestException(
              'Missing or failed blockchain transaction receipt.',
            );
          }
          txReceipt = receipt;
          txHash =
            String(receipt.hash || '')
              .trim()
              .toLowerCase() || null;
          this.logger.log(`On-chain settlement succeeded. TX: ${txHash}`);
        } catch (blockchainErr: unknown) {
          this.logger.error('RAW BLOCKCHAIN SETTLEMENT ERROR:', blockchainErr);
          const errObj = blockchainErr as { reason?: string; message?: string };
          throw new BadRequestException(
            `On-chain release failed: ${errObj.reason || errObj.message || this.formatError(blockchainErr)}`,
          );
        }
      }

      const updatedDispute = await this.dataSource.transaction(
        async (manager) => {
          const lockedDispute = await manager.findOne(Dispute, {
            where: { id: disputeId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!lockedDispute) {
            throw new NotFoundException('Dispute record not found');
          }
          if (TERMINAL_STATUSES.includes(lockedDispute.status)) {
            throw new BadRequestException(
              'Dispute has already reached a terminal state',
            );
          }

          if (isTradeDispute) {
            await this.handleFinancialResolution(
              lockedDispute.referenceId,
              dto.status,
              manager,
              txReceipt,
              txHash,
            );
          }

          lockedDispute.status = dto.status;
          lockedDispute.adminNote = dto.adminNote;
          lockedDispute.adminId = adminId;
          lockedDispute.resolvedAt = new Date();
          const saved = await manager.save(Dispute, lockedDispute);

          await this.auditService.log(
            {
              adminId,
              targetId: disputeId,
              action: AdminAction.DISPUTE_RESOLVED,
              reason: `Resolution: ${dto.status}. Note: ${dto.adminNote}${txHash ? ` | TX: ${txHash}` : ''}`,
            },
            manager,
          );

          return saved;
        },
      );

      try {
        await this.notificationOrchestrator.buildAndSave(
          dispute.userId,
          'dispute.resolved',
          {
            title: 'Dispute Resolved',
            message: `Your dispute for reference (${dispute.referenceId}) has been resolved. Outcome: ${dto.status}.`,
            status: dto.status,
            referenceId: dispute.referenceId,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send dispute resolution notification: ${this.formatError(err)}`,
        );
      }

      return updatedDispute;
    });
  }

  private async handleFinancialResolution(
    referenceId: string,
    targetStatus: DisputeStatus,
    manager: EntityManager,
    receipt?: ethers.TransactionReceipt,
    normalizedTxHash?: string | null,
  ): Promise<void> {
    const tradeRepo = manager.getRepository(Trade);

    // Lock the Trade row alone first (PostgreSQL forbids FOR UPDATE on LEFT JOINs).
    const lockedTrade = await tradeRepo.findOne({
      where: { id: referenceId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!lockedTrade) throw new BadRequestException('Trade not found');

    const trade = (await tradeRepo.findOne({
      where: { id: referenceId },
      relations: ['buyer', 'buyer.user', 'seller', 'seller.user', 'asset'],
    })) as TradeWithOptionalProduct | null;

    if (!trade) throw new BadRequestException('Trade not found');

    const productId = trade.productId ?? null;
    const listingId = lockedTrade.listingId ?? trade.listingId;

    switch (targetStatus) {
      case DisputeStatus.RESOLVED_FAVOR_BUYER:
        await this.escrowService.refundEscrowByTradeId(referenceId, manager);
        await tradeRepo.update(referenceId, {
          status: TradeStatus.CANCELLED,
        });
        if (listingId) {
          await manager.update(
            SecondaryMarketListing,
            { id: listingId },
            { status: ListingStatus.ACTIVE },
          );
        }
        break;

      case DisputeStatus.RESOLVED_FAVOR_SELLER:
        if (!receipt || receipt.status !== 1) {
          throw new BadRequestException(
            'Missing or failed blockchain transaction receipt.',
          );
        }

        try {
          this.logger.log(
            'Executing local escrow release and ownership updates...',
          );
          await this.escrowService.releaseEscrowByTradeId(referenceId, manager);
          await this.ownershipService.removeUnits(
            trade.seller.id,
            trade.asset.id,
            trade.units,
            manager,
            productId,
          );
          await this.ownershipService.addUnits(
            trade.buyer,
            trade.asset.id,
            trade.units,
            manager,
            productId,
          );

          await tradeRepo.update(referenceId, {
            txHash: normalizedTxHash ?? receipt.hash.toLowerCase(),
            status: TradeStatus.COMPLETED,
          });
          if (listingId) {
            await manager.update(
              SecondaryMarketListing,
              { id: listingId },
              { status: ListingStatus.SOLD },
            );
          }
          this.logger.log('Local financial resolution completed successfully.');
        } catch (dbErr: unknown) {
          this.logger.error('DB FINANCIAL RESOLUTION ERROR:', dbErr);
          throw new InternalServerErrorException(
            `Database update failed: ${this.formatError(dbErr)}`,
          );
        }
        break;

      default:
        throw new BadRequestException('Invalid resolution status');
    }
  }

  async getUserDisputes(userId: string): Promise<Dispute[]> {
    return this.disputeRepo.find({
      where: { userId },
      order: { createdAt: 'DESC' },
      relations: ['trade'],
    });
  }

  async getAllDisputes(): Promise<Dispute[]> {
    return this.disputeRepo.find({
      order: { createdAt: 'DESC' },
      relations: ['trade'],
    });
  }
}
