import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { LedgerSource } from 'src/ledger/enums/ledger-source.enum';
import * as TypeORM from 'typeorm';
import * as Bull from 'bull';
import { ethers } from 'ethers';

import { Investment } from './investment.entity';
import {
  CreateInvestmentDto,
  SettlementMode,
} from './dto/create-investment.dto';
import { CreateInvestmentIntentDto } from './dto/create-investment-intent.dto';
import { InvestorProfile } from 'src/investor/investor.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';
import { OfferingStatus } from '../asset/enums/investment-product.enum';
import { AssetToken } from 'src/tokenization/entities/asset-token.entity';
import { InvestmentStatus } from './enums/investment-status.enum';
import { OwnershipService } from 'src/ownership/ownership.service';
import { WalletService } from 'src/wallet/wallet.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { Ownership } from 'src/ownership/ownership.entity';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { Distribution } from '../distribution/distribution.entity';
import { DataSource } from 'typeorm';

type AssetWithStablecoin = Asset & {
  stablecoinAddress?: string;
  imageUrl?: string;
  targetRoi?: number;
};

type AssetTokenWithDecimals = Omit<AssetToken, 'decimals'> & {
  decimals?: number;
};

interface BlockchainTransferReceipt {
  hash?: string;
  transactionHash?: string;
}

export interface InvestmentListItem {
  id: string;
  productId: string | null;
  productName: string | null;
  trancheName: string | null;
  assetTitle?: string;
  asset?: { title?: string };
  amountInvested: number;
  roi: number;
  image?: string;
  distributionMode: string;
  batchId: string | null;
  status: InvestmentStatus;
  merkleProof: unknown[];
  distribution?: {
    batchId: string | null;
    distributionMode: string;
    merkleProof: unknown[];
    status: string;
  };
  date?: string | number | Date;
  createdAt?: string | number | Date;
  [key: string]: unknown;
}

@Injectable()
export class InvestmentService implements OnModuleInit {
  private readonly logger = new Logger(InvestmentService.name);
  private readonly provider: ethers.JsonRpcProvider;

  private readonly vaultInterface = new ethers.Interface([
    'function deposit(address stablecoin,uint256 amount)',
    'function previewDeposit(address stablecoin,uint256 amount) view returns (uint256)',
    'event StablecoinDeposited(' +
      'address indexed investor,' +
      'bytes32 indexed propertyId,' +
      'address indexed stablecoin,' +
      'uint256 amount,' +
      'uint256 tokensTransferred,' +
      'uint256 timestamp' +
      ')',
  ]);

  private readonly erc20Interface = new ethers.Interface([
    'event Transfer(' +
      'address indexed from,' +
      'address indexed to,' +
      'uint256 value' +
      ')',
  ]);

  constructor(
    @InjectRepository(Investment)
    private readonly investmentRepo: TypeORM.Repository<Investment>,
    @InjectRepository(AssetToken)
    private readonly assetTokenRepo: TypeORM.Repository<AssetToken>,
    @InjectRepository(Distribution)
    private readonly distributionRepo: TypeORM.Repository<Distribution>,
    @InjectQueue('investment-queue')
    private readonly investmentQueue: Bull.Queue,
    private readonly configService: ConfigService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly ownershipService: OwnershipService,
    private readonly walletService: WalletService,
    private readonly blockchainService: BlockchainService,
    private readonly dataSource: DataSource,
  ) {
    const rpcUrl = this.configService.get<string>('BLOCKCHAIN_RPC_URL');
    if (!rpcUrl) {
      throw new Error('BLOCKCHAIN_RPC_URL is required.');
    }
    this.provider = new ethers.JsonRpcProvider(rpcUrl);
  }

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private isPgUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: string; driverError?: { code?: string } };
    return e.code === '23505' || e.driverError?.code === '23505';
  }

  private buildIntentResponse(
    investment: Investment,
    product: InvestmentProduct | undefined,
    idempotentReplay = false,
  ) {
    const chainId = Number(
      investment.expectedChainId || this.getBlockchainChainId(),
    );
    const erc20Interface = new ethers.Interface([
      'function approve(address spender, uint256 amount) returns (bool)',
    ]);
    const approvalData =
      investment.expectedVaultAddress && investment.expectedStablecoinAmount
        ? erc20Interface.encodeFunctionData('approve', [
            investment.expectedVaultAddress,
            BigInt(investment.expectedStablecoinAmount),
          ])
        : undefined;

    return {
      success: true,
      investmentId: investment.id,
      productId: product?.id || investment.productId || null,
      status: investment.status,
      idempotentReplay,
      approvalPayload:
        investment.expectedStablecoinAddress && approvalData
          ? {
              to: investment.expectedStablecoinAddress,
              data: approvalData,
              value: '0x0',
              chainId,
            }
          : undefined,
      txPayload:
        investment.expectedVaultAddress && investment.expectedCalldata
          ? {
              to: investment.expectedVaultAddress,
              data: investment.expectedCalldata,
              value: '0x0',
              chainId,
            }
          : undefined,
      expectedWalletAddress: investment.expectedWalletAddress,
      expectedStablecoinAddress: investment.expectedStablecoinAddress,
      expectedStablecoinAmount: investment.expectedStablecoinAmount,
      expectedTokenAmount: investment.expectedTokenAmount,
      expiresAt: investment.intentExpiresAt,
    };
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.investmentQueue.add(
        'expire-stale-intents',
        {},
        {
          jobId: 'expire-stale-intents-cron',
          repeat: { every: 60_000 },
          removeOnComplete: true,
          removeOnFail: false,
        },
      );
    } catch (err: unknown) {
      this.logger.warn(
        `Could not schedule repeatable expire-stale-intents job: ${this.formatError(err)}`,
      );
    }
  }

  private resolveTargetProduct(
    asset: Asset | AssetWithStablecoin | null | undefined,
    expectedTokenAddress?: string | null,
    productId?: string | null,
  ): InvestmentProduct | undefined {
    const products = Array.isArray(asset?.products) ? asset.products : [];
    if (products.length === 0) return undefined;

    if (productId) {
      const byId = products.find((p) => p.id === productId);
      if (!byId) {
        throw new NotFoundException(
          'Selected investment product tranche does not belong to this asset.',
        );
      }
      return byId;
    }

    if (expectedTokenAddress) {
      const byAddress = products.find(
        (p) =>
          p.tokenAddress &&
          p.tokenAddress.toLowerCase() === expectedTokenAddress.toLowerCase(),
      );
      if (byAddress) return byAddress;
    }

    const withAddresses = [...products]
      .filter((p) => Boolean(p.tokenAddress || p.treasuryAddress))
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

    if (withAddresses.length > 0) return withAddresses[0];

    return [...products].sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )[0];
  }

  private async findLockedTrancheToken(
    manager: TypeORM.EntityManager,
    assetId: string,
    productId?: string | null,
  ): Promise<AssetToken | null> {
    const qb = manager
      .getRepository(AssetToken)
      .createQueryBuilder('token')
      .setLock('pessimistic_write')
      .where('token.assetId = :assetId', { assetId });

    if (productId) {
      qb.andWhere('token.productId = :productId', { productId });
    }

    return qb.orderBy('token.createdAt', 'DESC').getOne();
  }

  async getById(id: string): Promise<Investment | null> {
    return this.investmentRepo.findOne({
      where: { id },
    });
  }

  async claimInvestmentForProcessing(investmentId: string): Promise<boolean> {
    return this.investmentRepo.manager.transaction(async (manager) => {
      const locked = await manager.findOne(Investment, {
        where: { id: investmentId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!locked) return false;
      if (
        locked.status === InvestmentStatus.CONFIRMED ||
        locked.status === InvestmentStatus.FAILED ||
        locked.status === InvestmentStatus.PROCESSING
      ) {
        return false;
      }

      locked.status = InvestmentStatus.PROCESSING;
      await manager.save(Investment, locked);
      return true;
    });
  }

  async createInvestment(
    userId: string,
    dto: CreateInvestmentDto,
  ): Promise<Investment> {
    const settlementMode = dto.settlementMode || SettlementMode.OFF_CHAIN;

    if (settlementMode === SettlementMode.ON_CHAIN) {
      throw new BadRequestException(
        'Use /investments/intent for on-chain settlement.',
      );
    }

    const idempotencyKey = (
      dto.transactionId ||
      `OFFCHAIN-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
    ).slice(0, 128);

    const existingByKey = await this.investmentRepo.findOne({
      where: { idempotencyKey },
      relations: ['investor', 'investor.user'],
    });

    if (existingByKey) {
      if (existingByKey.investor?.user?.id !== userId) {
        throw new ConflictException(
          'Transaction ID is already associated with another account.',
        );
      }
      return existingByKey;
    }

    const savedInvestment = await this.investmentRepo.manager.transaction(
      async (manager) => {
        const rechecked = await manager.findOne(Investment, {
          where: { idempotencyKey },
          lock: { mode: 'pessimistic_write' },
        });

        if (rechecked) {
          const withOwner = await manager.findOne(Investment, {
            where: { id: rechecked.id },
            relations: ['investor', 'investor.user'],
          });

          if (
            withOwner?.investor?.user?.id &&
            withOwner.investor.user.id !== userId
          ) {
            throw new ConflictException(
              'Transaction ID is already associated with another account.',
            );
          }

          return withOwner || rechecked;
        }

        const wallet = await this.walletService.getOrCreateWallet(
          userId,
          manager,
        );
        const availableBalance = Number(wallet.availableBalance);

        if (availableBalance < Number(dto.amount)) {
          throw new BadRequestException('Insufficient balance.');
        }

        const investor = await manager.findOne(InvestorProfile, {
          where: { user: { id: userId } },
          relations: ['user'],
        });

        if (!investor) {
          throw new BadRequestException('Investor profile not found.');
        }

        const asset = await manager.findOne(Asset, {
          where: { id: dto.assetId },
          relations: ['partner', 'partner.user', 'products'],
        });

        if (!asset) {
          throw new NotFoundException('Asset not found.');
        }

        const targetProduct = this.resolveTargetProduct(
          asset,
          undefined,
          dto.productId,
        );

        if (
          targetProduct &&
          targetProduct.offeringStatus !== OfferingStatus.ACTIVE
        ) {
          throw new BadRequestException(
            'Selected investment tranche is not active for investment.',
          );
        }

        const token = await this.findLockedTrancheToken(
          manager,
          dto.assetId,
          targetProduct?.id,
        );

        if (!token) {
          throw new BadRequestException('Asset or tranche is not tokenized.');
        }

        const amount = Number(dto.amount);
        const sharePrice = Number(targetProduct?.unitPrice || token.sharePrice);

        if (!Number.isFinite(amount) || amount <= 0) {
          throw new BadRequestException(
            'Investment amount must be greater than zero.',
          );
        }

        if (
          targetProduct?.minimumInvestment &&
          amount < Number(targetProduct.minimumInvestment)
        ) {
          throw new BadRequestException(
            `Minimum investment for this tranche is SAR ${Number(targetProduct.minimumInvestment).toLocaleString()}.`,
          );
        }

        if (!Number.isFinite(sharePrice) || sharePrice <= 0) {
          throw new BadRequestException(
            'Tranche or asset share price is invalid.',
          );
        }

        const shares = this.calculateShares(amount, sharePrice);

        if (shares > Number(token.availableShares)) {
          throw new BadRequestException('Not enough shares available.');
        }

        token.availableShares = Number(token.availableShares) - shares;
        await manager.save(AssetToken, token);

        const investment = manager.create(Investment, {
          investor,
          asset: { id: dto.assetId } as Asset,
          ...(targetProduct?.id ? { productId: targetProduct.id } : {}),
          amount,
          units: shares,
          unitPriceAtPurchase: sharePrice,
          status: InvestmentStatus.PENDING,
          settlementMode: SettlementMode.OFF_CHAIN,
          idempotencyKey,
          expectedTokenAddress: targetProduct?.tokenAddress ?? undefined,
          expectedVaultAddress: targetProduct?.treasuryAddress ?? undefined,
        });

        const saved = await manager.save(Investment, investment);

        await this.investmentQueue.add(
          'process-investment',
          {
            investmentId: saved.id,
            productId: targetProduct?.id,
          },
          {
            jobId: `offchain-${saved.id}`,
            attempts: 3,
            backoff: { type: 'fixed', delay: 5000 },
            removeOnComplete: true,
          },
        );

        return saved;
      },
    );

    try {
      const fullSaved = await this.investmentRepo.findOne({
        where: { id: savedInvestment.id },
        relations: ['asset', 'asset.products', 'investor', 'investor.user'],
      });
      if (fullSaved?.investor?.user?.id && fullSaved.asset) {
        const tranche = this.resolveTargetProduct(
          fullSaved.asset,
          fullSaved.expectedTokenAddress,
          dto.productId,
        );
        const targetLabel = tranche?.productName
          ? `${fullSaved.asset.title} (${tranche.productName})`
          : fullSaved.asset.title;

        await this.notificationOrchestrator.buildAndSave(
          fullSaved.investor.user.id,
          'investment.created',
          {
            title: 'Investment Request Processing',
            message: `Your investment request of SAR ${fullSaved.amount} in "${targetLabel}" is queued for processing.`,
            amount: fullSaved.amount,
            asset: fullSaved.asset.title,
            productId: tranche?.id,
            timestamp: new Date(),
          },
        );
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to dispatch off-chain investment notification: ${this.formatError(err)}`,
      );
    }

    return savedInvestment;
  }

  async finalizeTokenization(
    investmentId: string,
    txHash: string,
  ): Promise<void> {
    const normalizedHash = txHash.toLowerCase();
    const receipt = await this.provider
      .getTransactionReceipt(normalizedHash)
      .catch(() => null);

    const confirmedInvestment = await this.investmentRepo.manager.transaction(
      async (manager) => {
        const investment = await manager.findOne(Investment, {
          where: { id: investmentId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!investment || investment.status === InvestmentStatus.CONFIRMED) {
          return null;
        }

        const effectInserted = await manager
          .createQueryBuilder()
          .insert()
          .into('settlement_effects')
          .values({ effectKey: `finalize:${investmentId}:${normalizedHash}` })
          .orIgnore()
          .execute();

        if (effectInserted.identifiers.length === 0) {
          return null;
        }

        const fullInvestment = await manager.findOne(Investment, {
          where: { id: investmentId },
          relations: [
            'asset',
            'asset.partner',
            'asset.partner.user',
            'asset.products',
            'investor',
            'investor.user',
          ],
        });

        if (
          !fullInvestment ||
          !fullInvestment.asset ||
          !fullInvestment.investor?.user?.id ||
          !fullInvestment.asset.partner?.user?.id
        ) {
          return null;
        }

        const asset = fullInvestment.asset;
        const targetProduct = this.resolveTargetProduct(
          asset,
          fullInvestment.expectedTokenAddress,
          fullInvestment.productId,
        );

        const token = await this.findLockedTrancheToken(
          manager,
          asset.id,
          targetProduct?.id ?? fullInvestment.productId,
        );

        if (fullInvestment.status === InvestmentStatus.FAILED && token) {
          const requiredShares = Number(fullInvestment.units || 0);
          token.availableShares = Math.max(
            0,
            Number(token.availableShares || 0) - requiredShares,
          );
          await manager.save(AssetToken, token);
        }

        await this.walletService.transfer(
          fullInvestment.investor.user.id,
          asset.partner.user.id,
          fullInvestment.amount,
          LedgerSource.ASSET_INVESTMENT,
          `Investment Finalized: ${asset.title} (${normalizedHash})`,
          manager,
        );

        const existingOwnership = await manager.findOne(Ownership, {
          where: targetProduct?.id
            ? {
                investorId: fullInvestment.investor.id,
                assetId: asset.id,
                productId: targetProduct.id,
              }
            : { investorId: fullInvestment.investor.id, assetId: asset.id },
        });

        if (targetProduct) {
          targetProduct.funded =
            Number(targetProduct.funded || 0) + Number(fullInvestment.amount);
          if (!existingOwnership) {
            targetProduct.investors = Number(targetProduct.investors || 0) + 1;
          }
          await manager.save(InvestmentProduct, targetProduct);
        }

        await this.ownershipService.addShares(
          fullInvestment.investor,
          asset,
          fullInvestment.units,
          manager,
          targetProduct?.id ?? fullInvestment.productId ?? null,
          `inv:${investmentId}:${normalizedHash}`,
        );

        fullInvestment.status = InvestmentStatus.CONFIRMED;
        fullInvestment.txHash = normalizedHash;
        fullInvestment.blockNumber = receipt?.blockNumber
          ? String(receipt.blockNumber)
          : fullInvestment.blockNumber;
        fullInvestment.blockHash =
          receipt?.blockHash ?? fullInvestment.blockHash;
        fullInvestment.failureReason = undefined;
        fullInvestment.failedAt = undefined;
        fullInvestment.confirmedAt = new Date();
        return manager.save(Investment, fullInvestment);
      },
    );

    if (confirmedInvestment) {
      const reloaded = await this.investmentRepo.findOne({
        where: { id: confirmedInvestment.id },
        relations: [
          'asset',
          'investor',
          'investor.user',
          'asset.partner',
          'asset.partner.user',
        ],
      });

      if (reloaded && reloaded.asset && reloaded.investor?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          reloaded.investor.user.id,
          'investment.created',
          {
            title: 'Investment Confirmed!',
            message: `Your investment of SAR ${reloaded.amount} in "${reloaded.asset.title}" is now finalized.`,
            amount: reloaded.amount,
            asset: reloaded.asset.title,
            timestamp: new Date(),
          },
        );

        if (reloaded.asset?.partner?.user?.id) {
          await this.notificationOrchestrator.buildAndSave(
            reloaded.asset.partner.user.id,
            'investment.partner.funded',
            {
              title: 'New Investment Funded',
              message: `An investment of SAR ${reloaded.amount} was successfully completed for your asset "${reloaded.asset.title}".`,
              amount: reloaded.amount,
              asset: reloaded.asset.title,
              timestamp: new Date(),
            },
          );
        }
      }
    }
  }

  async createInvestmentIntent(userId: string, dto: CreateInvestmentIntentDto) {
    if (dto.settlementMode !== SettlementMode.ON_CHAIN) {
      throw new BadRequestException(
        'Investment intent requires ON_CHAIN settlement mode.',
      );
    }

    if (!dto.assetId || dto.amount === undefined || dto.amount === null) {
      throw new BadRequestException('Asset ID and amount are required.');
    }

    const idempotencyKey = dto.idempotencyKey?.trim()
      ? dto.idempotencyKey.trim().slice(0, 128)
      : null;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const investor = await queryRunner.manager.findOne(InvestorProfile, {
        where: { user: { id: userId } },
        relations: ['user'],
      });

      if (!investor?.user) {
        throw new BadRequestException('Investor profile not found.');
      }

      const databaseWallet = investor.user.walletAddress?.toLowerCase();

      if (!databaseWallet || !ethers.isAddress(databaseWallet)) {
        throw new BadRequestException('Investor wallet is not configured.');
      }

      if (
        dto.walletAddress &&
        dto.walletAddress.toLowerCase() !== databaseWallet
      ) {
        throw new BadRequestException(
          'Provided wallet address does not match your registered investor wallet.',
        );
      }

      if (idempotencyKey) {
        const existingIntent = await queryRunner.manager.findOne(Investment, {
          where: {
            expectedWalletAddress: databaseWallet,
            idempotencyKey,
          },
          relations: ['asset', 'asset.products', 'investor', 'investor.user'],
        });

        if (existingIntent) {
          if (existingIntent.investor?.user?.id !== userId) {
            throw new ConflictException(
              'Idempotency key is already associated with another account.',
            );
          }

          await queryRunner.rollbackTransaction();
          const product = this.resolveTargetProduct(
            existingIntent.asset,
            existingIntent.expectedTokenAddress,
            existingIntent.productId,
          );
          return this.buildIntentResponse(existingIntent, product, true);
        }
      }

      const asset = (await queryRunner.manager.findOne(Asset, {
        where: { id: dto.assetId },
        relations: ['products'],
      })) as AssetWithStablecoin | null;

      if (!asset) {
        throw new NotFoundException('Asset not found.');
      }

      const targetProduct = this.resolveTargetProduct(
        asset,
        undefined,
        dto.productId,
      );

      if (
        targetProduct &&
        targetProduct.offeringStatus !== OfferingStatus.ACTIVE
      ) {
        throw new BadRequestException(
          'Selected investment tranche is not active for investment.',
        );
      }

      const treasuryAddress = targetProduct?.treasuryAddress;
      const tokenAddress = targetProduct?.tokenAddress;

      if (!treasuryAddress || !ethers.isAddress(treasuryAddress)) {
        throw new BadRequestException(
          'Tranche TreasuryVault is not configured correctly.',
        );
      }

      if (!tokenAddress || !ethers.isAddress(tokenAddress)) {
        throw new BadRequestException(
          'Tranche token address is not configured correctly.',
        );
      }

      const token = (await this.findLockedTrancheToken(
        queryRunner.manager,
        dto.assetId,
        targetProduct?.id,
      )) as AssetTokenWithDecimals | null;

      if (!token) {
        throw new BadRequestException('Tranche token record not found.');
      }

      const amount = Number(dto.amount);
      const sharePrice = Number(targetProduct?.unitPrice || token.sharePrice);

      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException(
          'Investment amount must be greater than zero.',
        );
      }

      if (
        targetProduct?.minimumInvestment &&
        amount < Number(targetProduct.minimumInvestment)
      ) {
        throw new BadRequestException(
          `Minimum investment for this tranche is SAR ${Number(targetProduct.minimumInvestment).toLocaleString()}.`,
        );
      }

      if (!Number.isFinite(sharePrice) || sharePrice <= 0) {
        throw new BadRequestException(
          'Tranche or asset share price is invalid.',
        );
      }

      const preciseShares = this.calculateShares(amount, sharePrice);

      if (preciseShares > Number(token.availableShares)) {
        throw new BadRequestException('Not enough shares available.');
      }

      const tokenDecimals = Number(token.decimals);

      if (
        !Number.isInteger(tokenDecimals) ||
        tokenDecimals < 0 ||
        tokenDecimals > 36
      ) {
        throw new BadRequestException('Invalid asset token decimals.');
      }

      const stablecoinAddress =
        asset.stablecoinAddress ||
        this.configService.get<string>('DEFAULT_STABLECOIN_ADDRESS');

      if (!stablecoinAddress || !ethers.isAddress(stablecoinAddress)) {
        throw new BadRequestException(
          'Stablecoin address is not configured correctly.',
        );
      }

      const configuredDecimals = this.configService.get<string>(
        'STABLECOIN_DECIMALS',
      );
      const stablecoinDecimals = Number(configuredDecimals || '6');

      if (
        !Number.isInteger(stablecoinDecimals) ||
        stablecoinDecimals < 0 ||
        stablecoinDecimals > 36
      ) {
        throw new BadRequestException(
          'Invalid stablecoin decimals configuration.',
        );
      }

      const stablecoinAmount = ethers.parseUnits(
        amount.toFixed(2),
        stablecoinDecimals,
      );

      let expectedTokenAmount = ethers.parseUnits(
        preciseShares.toString(),
        tokenDecimals,
      );

      try {
        const quotedVaultTokens =
          await this.blockchainService.previewTreasuryVaultDeposit(
            treasuryAddress,
            stablecoinAddress,
            stablecoinAmount,
          );
        if (quotedVaultTokens > 0n) {
          expectedTokenAmount = quotedVaultTokens;
        }
      } catch (err: unknown) {
        this.logger.warn(
          `previewDeposit unavailable for vault ${treasuryAddress}, falling back to preciseShares: ${this.formatError(err)}`,
        );
      }

      const vaultBalance = await this.blockchainService.getTokenBalance(
        tokenAddress,
        treasuryAddress,
      );
      if (vaultBalance < expectedTokenAmount) {
        throw new BadRequestException(
          `Insufficient asset token balance in TreasuryVault (${ethers.formatUnits(vaultBalance, tokenDecimals)} available vs ${ethers.formatUnits(expectedTokenAmount, tokenDecimals)} required).`,
        );
      }

      const encodedData = this.vaultInterface.encodeFunctionData('deposit', [
        stablecoinAddress,
        stablecoinAmount,
      ]);

      const chainId = this.getBlockchainChainId();

      token.availableShares = Number(token.availableShares) - preciseShares;
      await queryRunner.manager.save(AssetToken, token);

      const intentTtlMinutes = Number(
        this.configService.get<string>('INVESTMENT_INTENT_TTL_MINUTES') || '15',
      );
      const intentExpiresAt = new Date(
        Date.now() + Math.max(1, intentTtlMinutes) * 60 * 1000,
      );

      const investment = queryRunner.manager.create(Investment, {
        investor,
        asset: { id: dto.assetId } as Asset,
        ...(targetProduct?.id ? { productId: targetProduct.id } : {}),
        amount,
        units: preciseShares,
        unitPriceAtPurchase: sharePrice,
        status: InvestmentStatus.PENDING,
        settlementMode: dto.settlementMode,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        walletAddress: databaseWallet,
        expectedWalletAddress: databaseWallet,
        expectedChainId: String(chainId),
        expectedVaultAddress: treasuryAddress.toLowerCase(),
        expectedCalldata: encodedData,
        expectedStablecoinAddress: stablecoinAddress.toLowerCase(),
        expectedStablecoinAmount: stablecoinAmount.toString(),
        expectedTokenAddress: tokenAddress.toLowerCase(),
        expectedTokenAmount: expectedTokenAmount.toString(),
        intentExpiresAt,
      });

      const savedInvestment = await queryRunner.manager.save(
        Investment,
        investment,
      );

      await queryRunner.commitTransaction();

      try {
        const targetLabel = targetProduct?.productName
          ? `${asset.title} (${targetProduct.productName})`
          : asset.title;

        await this.notificationOrchestrator.buildAndSave(
          investor.user.id,
          'investment.intent_created',
          {
            title: 'On-Chain Investment Intent Ready',
            message: `Please sign your on-chain transaction of SAR ${amount} for "${targetLabel}".`,
            amount,
            asset: asset.title,
            productId: targetProduct?.id,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to dispatch intent notification: ${this.formatError(err)}`,
        );
      }

      return this.buildIntentResponse(savedInvestment, targetProduct, false);
    } catch (error: unknown) {
      await queryRunner.rollbackTransaction();

      if (idempotencyKey && this.isPgUniqueViolation(error)) {
        const investor = await this.investmentRepo.manager.findOne(
          InvestorProfile,
          {
            where: { user: { id: userId } },
            relations: ['user'],
          },
        );
        const wallet = investor?.user?.walletAddress?.toLowerCase();
        if (wallet) {
          const existingIntent = await this.investmentRepo.findOne({
            where: { expectedWalletAddress: wallet, idempotencyKey },
            relations: ['asset', 'asset.products', 'investor', 'investor.user'],
          });
          if (existingIntent) {
            if (existingIntent.investor?.user?.id !== userId) {
              throw new ConflictException(
                'Idempotency key is already associated with another account.',
              );
            }
            const product = this.resolveTargetProduct(
              existingIntent.asset,
              existingIntent.expectedTokenAddress,
              existingIntent.productId,
            );
            return this.buildIntentResponse(existingIntent, product, true);
          }
        }
      }

      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.error(
        `Failed to create investment intent: ${this.formatError(error)}`,
        stack,
      );
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async submitOnChainTransaction(
    userId: string,
    investmentId: string,
    txHash: string,
  ) {
    if (!txHash || !ethers.isHexString(txHash, 32)) {
      throw new BadRequestException('Invalid transaction hash.');
    }

    const normalizedHash = txHash.toLowerCase();

    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['investor', 'investor.user'],
    });

    if (!investment) {
      throw new NotFoundException('Investment intent not found.');
    }

    if (investment.investor?.user?.id !== userId) {
      throw new ForbiddenException(
        'You are not authorized to submit a transaction for this investment.',
      );
    }

    if (investment.status === InvestmentStatus.CONFIRMED) {
      if (investment.txHash?.toLowerCase() === normalizedHash) {
        return {
          success: true,
          investmentId,
          status: InvestmentStatus.CONFIRMED,
          txHash: investment.txHash,
        };
      }

      throw new ConflictException(
        'This investment has already been finalized with another transaction.',
      );
    }

    if (investment.status === InvestmentStatus.FAILED) {
      if (!investment.txHash) {
        await this.investmentRepo.manager.transaction(async (manager) => {
          const locked = await manager.findOne(Investment, {
            where: { id: investmentId },
            lock: { mode: 'pessimistic_write' },
          });
          if (!locked || locked.status === InvestmentStatus.CONFIRMED) return;
          if (!locked.txHash) {
            locked.txHash = normalizedHash;
            await manager.save(Investment, locked);
          }
        });

        await this.investmentQueue.add(
          'verify-onchain-investment',
          {
            investmentId,
            txHash: normalizedHash,
          },
          {
            jobId: `onchain-late-${investmentId}-${normalizedHash}`,
            attempts: 15,
            backoff: { type: 'fixed', delay: 5000 },
            removeOnComplete: true,
            removeOnFail: false,
          },
        );

        return {
          success: true,
          investmentId,
          status: InvestmentStatus.FAILED,
          txHash: normalizedHash,
          message:
            'Intent had expired; checking if your transaction settled on-chain.',
        };
      }

      throw new ConflictException('This investment has already failed.');
    }

    const existing = await this.investmentRepo.findOne({
      where: { txHash: normalizedHash },
    });

    if (existing && existing.id !== investmentId) {
      throw new ConflictException(
        'This blockchain transaction is already associated with another investment.',
      );
    }

    const finalStatus: InvestmentStatus =
      await this.investmentRepo.manager.transaction(async (manager) => {
        const locked = await manager.findOne(Investment, {
          where: { id: investmentId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!locked) {
          throw new NotFoundException('Investment not found.');
        }

        if (locked.status === InvestmentStatus.CONFIRMED) {
          return InvestmentStatus.CONFIRMED;
        }

        if (locked.status === InvestmentStatus.FAILED) {
          throw new ConflictException('This investment has already failed.');
        }

        if (locked.txHash && locked.txHash.toLowerCase() !== normalizedHash) {
          throw new ConflictException(
            'A different blockchain transaction is already processing for this investment.',
          );
        }

        locked.txHash = normalizedHash;
        locked.status = InvestmentStatus.PROCESSING;

        await manager.save(Investment, locked);
        return InvestmentStatus.PROCESSING;
      });

    if (finalStatus !== InvestmentStatus.CONFIRMED) {
      await this.investmentQueue.add(
        'verify-onchain-investment',
        {
          investmentId,
          txHash: normalizedHash,
        },
        {
          jobId: `onchain-${investmentId}-${normalizedHash}`,
          attempts: 30,
          backoff: {
            type: 'fixed',
            delay: 5000,
          },
          removeOnComplete: true,
          removeOnFail: false,
        },
      );
    }

    return {
      success: true,
      investmentId,
      status: finalStatus,
      txHash: normalizedHash,
      message:
        finalStatus === InvestmentStatus.CONFIRMED
          ? 'Transaction already confirmed.'
          : 'Transaction submitted. Remzik is verifying the blockchain transaction.',
    };
  }

  async expireStalePendingInvestments(maxAgeMinutes?: number): Promise<number> {
    const ttlMinutes =
      maxAgeMinutes ??
      Number(
        this.configService.get<string>('INVESTMENT_INTENT_TTL_MINUTES') || '15',
      );
    const graceCutoff = new Date(Date.now() - 30_000);
    const fallbackCutoff = new Date(
      Date.now() - Math.max(1, ttlMinutes) * 60 * 1000,
    );

    const staleInvestments = await this.investmentRepo
      .createQueryBuilder('inv')
      .select(['inv.id'])
      .where('inv.settlementMode = :mode', { mode: SettlementMode.ON_CHAIN })
      .andWhere('inv.status = :status', { status: InvestmentStatus.PENDING })
      .andWhere('(inv.txHash IS NULL OR inv.txHash NOT LIKE :hexPrefix)', {
        hexPrefix: '0x%',
      })
      .andWhere(
        '((inv.intentExpiresAt IS NOT NULL AND inv.intentExpiresAt <= :graceCutoff) OR (inv.intentExpiresAt IS NULL AND inv.createdAt <= :fallbackCutoff))',
        { graceCutoff, fallbackCutoff },
      )
      .getMany();

    let expiredCount = 0;
    for (const inv of staleInvestments) {
      await this.handleInvestmentFailure(
        inv.id,
        'Investment intent timed out before completion.',
      );
      expiredCount += 1;
    }

    return expiredCount;
  }

  async verifyOnChainInvestment(investmentId: string, txHash: string) {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['asset', 'asset.products', 'investor', 'investor.user'],
    });

    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }

    if (investment.status === InvestmentStatus.CONFIRMED) {
      return {
        success: true,
        investmentId,
        status: InvestmentStatus.CONFIRMED,
        txHash: investment.txHash,
      };
    }

    if (
      investment.status === InvestmentStatus.FAILED &&
      investment.txHash &&
      investment.txHash.toLowerCase() !== txHash.toLowerCase()
    ) {
      return {
        success: false,
        investmentId,
        status: InvestmentStatus.FAILED,
      };
    }

    if (
      investment.txHash &&
      investment.txHash.toLowerCase() !== txHash.toLowerCase()
    ) {
      throw new ConflictException(
        'Transaction hash does not match the investment record.',
      );
    }

    const expectedWallet = investment.expectedWalletAddress;
    const expectedVault = investment.expectedVaultAddress;
    const expectedCalldata = investment.expectedCalldata;
    const expectedStablecoin = investment.expectedStablecoinAddress;
    const expectedStablecoinAmount = investment.expectedStablecoinAmount;
    const expectedTokenAmount = investment.expectedTokenAmount;

    const fallbackProduct = this.resolveTargetProduct(
      investment.asset,
      investment.expectedTokenAddress,
      investment.productId,
    );
    const expectedTokenAddress =
      investment.expectedTokenAddress || fallbackProduct?.tokenAddress;

    if (!expectedWallet || !ethers.isAddress(expectedWallet)) {
      return this.failVerification(
        investmentId,
        'Investment wallet intent is invalid.',
      );
    }

    if (!expectedVault || !ethers.isAddress(expectedVault)) {
      return this.failVerification(
        investmentId,
        'Investment vault intent is invalid.',
      );
    }

    if (!expectedCalldata) {
      return this.failVerification(
        investmentId,
        'Investment calldata snapshot is missing.',
      );
    }

    if (!expectedStablecoin || !ethers.isAddress(expectedStablecoin)) {
      return this.failVerification(
        investmentId,
        'Investment stablecoin snapshot is invalid.',
      );
    }

    if (!expectedStablecoinAmount) {
      return this.failVerification(
        investmentId,
        'Investment stablecoin amount snapshot is missing.',
      );
    }

    if (!expectedTokenAddress || !ethers.isAddress(expectedTokenAddress)) {
      return this.failVerification(
        investmentId,
        'Investment token address snapshot is invalid.',
      );
    }

    if (!expectedTokenAmount) {
      return this.failVerification(
        investmentId,
        'Investment token amount snapshot is missing.',
      );
    }

    const tx = await this.provider.getTransaction(txHash);

    if (!tx) {
      throw new Error('TRANSACTION_NOT_PROPAGATED');
    }

    const expectedChainId = BigInt(String(investment.expectedChainId));
    const network = await this.provider.getNetwork();

    if (network.chainId !== expectedChainId) {
      throw new InternalServerErrorException(
        'Blockchain RPC is connected to the wrong network.',
      );
    }

    if (!tx.from || tx.from.toLowerCase() !== expectedWallet.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'Transaction sender does not match the investment wallet.',
      );
    }

    if (!tx.to || tx.to.toLowerCase() !== expectedVault.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'Transaction destination does not match the investment TreasuryVault.',
      );
    }

    if (!tx.data || tx.data.toLowerCase() !== expectedCalldata.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'Transaction calldata does not match the investment intent.',
      );
    }

    if (tx.value !== 0n) {
      return this.failVerification(
        investmentId,
        'TreasuryVault deposit must not send native currency.',
      );
    }

    let decoded: ethers.TransactionDescription | null = null;

    try {
      decoded = this.vaultInterface.parseTransaction({
        data: tx.data,
        value: tx.value,
      });
    } catch {
      return this.failVerification(
        investmentId,
        'Unable to decode TreasuryVault transaction.',
      );
    }

    if (!decoded || decoded.name !== 'deposit') {
      return this.failVerification(
        investmentId,
        'Transaction is not a valid TreasuryVault deposit.',
      );
    }

    const decodedStablecoin = String(decoded.args[0]);
    const decodedAmount = BigInt(String(decoded.args[1]));

    if (decodedStablecoin.toLowerCase() !== expectedStablecoin.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'Stablecoin does not match the investment intent.',
      );
    }

    if (decodedAmount !== BigInt(expectedStablecoinAmount)) {
      return this.failVerification(
        investmentId,
        'Stablecoin amount does not match the investment intent.',
      );
    }

    const receipt = await this.provider.getTransactionReceipt(txHash);

    if (!receipt) {
      throw new Error('TRANSACTION_NOT_MINED');
    }

    if (receipt.status !== 1) {
      return this.failVerification(
        investmentId,
        'On-chain transaction reverted.',
      );
    }

    const requiredConfirmations = Number(
      this.configService.get<string>('BLOCKCHAIN_CONFIRMATIONS') || '1',
    );
    const currentBlock = await this.provider.getBlockNumber();
    const confirmations = currentBlock - receipt.blockNumber + 1;

    if (confirmations < requiredConfirmations) {
      return {
        success: true,
        investmentId,
        status: InvestmentStatus.PROCESSING,
        txHash,
        confirmations,
        requiredConfirmations,
        message:
          'Transaction mined but waiting for required blockchain confirmations.',
      };
    }

    const vaultEvent = this.findStablecoinDepositedEvent(
      receipt,
      expectedVault,
    );

    if (!vaultEvent) {
      return this.failVerification(
        investmentId,
        'TreasuryVault StablecoinDeposited event was not found.',
      );
    }

    const eventInvestor = String(vaultEvent.args[0]);
    const eventStablecoin = String(vaultEvent.args[2]);
    const eventAmount = BigInt(String(vaultEvent.args[3]));
    const eventTokensTransferred = BigInt(String(vaultEvent.args[4]));

    if (eventInvestor.toLowerCase() !== expectedWallet.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'TreasuryVault event investor does not match the investment wallet.',
      );
    }

    if (eventStablecoin.toLowerCase() !== expectedStablecoin.toLowerCase()) {
      return this.failVerification(
        investmentId,
        'TreasuryVault event stablecoin does not match the investment intent.',
      );
    }

    if (eventAmount !== BigInt(expectedStablecoinAmount)) {
      return this.failVerification(
        investmentId,
        'TreasuryVault event amount does not match the investment intent.',
      );
    }

    const stablecoinTransfer = this.findERC20Transfer(
      receipt,
      expectedStablecoin,
      expectedWallet,
      expectedVault,
    );

    if (!stablecoinTransfer) {
      return this.failVerification(
        investmentId,
        'Actual stablecoin Transfer event was not found.',
      );
    }

    if (stablecoinTransfer.amount !== BigInt(expectedStablecoinAmount)) {
      return this.failVerification(
        investmentId,
        'Actual stablecoin transfer amount does not match the investment intent.',
      );
    }

    const tokenTransfer = this.findERC20Transfer(
      receipt,
      expectedTokenAddress,
      expectedVault,
      expectedWallet,
    );

    if (!tokenTransfer) {
      return this.failVerification(
        investmentId,
        'Expected asset token transfer to investor was not found.',
      );
    }

    const expectedTokenBigInt = BigInt(expectedTokenAmount);
    const tokenDiff =
      tokenTransfer.amount > expectedTokenBigInt
        ? tokenTransfer.amount - expectedTokenBigInt
        : expectedTokenBigInt - tokenTransfer.amount;

    const maxAllowedDifference = 10_000_000_000_000n;

    if (
      tokenDiff > maxAllowedDifference ||
      eventTokensTransferred !== tokenTransfer.amount
    ) {
      this.logger.warn(
        `Token transfer mismatch for investment ${investmentId}: Expected ${expectedTokenBigInt.toString()}, Got ${tokenTransfer.amount.toString()} (event=${eventTokensTransferred.toString()}, Diff: ${tokenDiff.toString()})`,
      );

      return this.failVerification(
        investmentId,
        'Asset token transfer amount does not match the investment intent.',
      );
    }

    const finalized = await this.finalizeVerifiedInvestment(
      investmentId,
      txHash,
      receipt.blockNumber,
      receipt.blockHash,
    );

    if (!finalized) {
      return {
        success: false,
        investmentId,
        status: InvestmentStatus.FAILED,
        txHash,
        reason:
          'Transaction confirmed after timeout, but tranche shares were no longer available.',
      };
    }

    const reloaded = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: [
        'asset',
        'investor',
        'investor.user',
        'asset.partner',
        'asset.partner.user',
      ],
    });

    if (reloaded?.investor?.user?.id && reloaded.asset) {
      await this.notificationOrchestrator.buildAndSave(
        reloaded.investor.user.id,
        'investment.created',
        {
          title: 'On-Chain Investment Confirmed!',
          message: `Your on-chain investment of SAR ${reloaded.amount} in "${reloaded.asset.title}" is confirmed.`,
          amount: reloaded.amount,
          asset: reloaded.asset.title,
          timestamp: new Date(),
        },
      );

      if (reloaded.asset?.partner?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          reloaded.asset.partner.user.id,
          'investment.partner.funded',
          {
            title: 'New On-Chain Investment Funded',
            message: `An on-chain investment of SAR ${reloaded.amount} was successfully verified for your asset "${reloaded.asset.title}".`,
            amount: reloaded.amount,
            asset: reloaded.asset.title,
            timestamp: new Date(),
          },
        );
      }
    }

    return {
      success: true,
      investmentId,
      status: InvestmentStatus.CONFIRMED,
      txHash,
    };
  }

  private async finalizeVerifiedInvestment(
    investmentId: string,
    txHash: string,
    blockNumber: number,
    blockHash: string | null,
  ): Promise<boolean> {
    const normalizedHash = txHash.toLowerCase();

    return this.dataSource.transaction(async (manager) => {
      const investment = await manager.findOne(Investment, {
        where: { id: investmentId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!investment) {
        throw new NotFoundException('Investment not found.');
      }

      if (investment.status === InvestmentStatus.CONFIRMED) {
        return true;
      }

      const effectInserted = await manager
        .createQueryBuilder()
        .insert()
        .into('settlement_effects')
        .values({ effectKey: `finalize:${investmentId}:${normalizedHash}` })
        .orIgnore()
        .execute();

      if (effectInserted.identifiers.length === 0) {
        return true;
      }

      const fullInvestment = await manager.findOne(Investment, {
        where: { id: investmentId },
        relations: ['asset', 'asset.products', 'investor', 'investor.user'],
      });

      if (
        !fullInvestment ||
        !fullInvestment.asset ||
        !fullInvestment.investor
      ) {
        throw new NotFoundException('Investment relations are missing.');
      }

      const asset = await manager.findOne(Asset, {
        where: { id: fullInvestment.asset.id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!asset) {
        throw new NotFoundException('Investment asset not found.');
      }

      asset.products = fullInvestment.asset.products || [];

      const targetProduct = this.resolveTargetProduct(
        asset,
        fullInvestment.expectedTokenAddress,
        fullInvestment.productId,
      );

      if (
        investment.status === InvestmentStatus.FAILED &&
        investment.failedAt
      ) {
        const token = await this.findLockedTrancheToken(
          manager,
          asset.id,
          targetProduct?.id ?? investment.productId,
        );
        const requiredShares = Number(investment.units || 0);
        const currentAvailable = Number(token?.availableShares ?? 0);

        if (!token || currentAvailable < requiredShares) {
          this.logger.error(
            `Late tx ${normalizedHash} succeeded for timed-out investment ${investmentId}, but only ${currentAvailable} of ${requiredShares} shares remain available.`,
          );
          investment.failureReason = `${investment.failureReason ? `${investment.failureReason} | ` : ''}Late tx ${normalizedHash} mined after timeout without available shares`;
          await manager.save(Investment, investment);
          return false;
        }

        token.availableShares = currentAvailable - requiredShares;
        await manager.save(AssetToken, token);
      }

      const existingOwnership = await manager.findOne(Ownership, {
        where: targetProduct?.id
          ? {
              investorId: fullInvestment.investor.id,
              assetId: asset.id,
              productId: targetProduct.id,
            }
          : {
              investorId: fullInvestment.investor.id,
              assetId: asset.id,
            },
      });

      if (targetProduct) {
        targetProduct.funded =
          Number(targetProduct.funded || 0) + Number(fullInvestment.amount);
        if (!existingOwnership) {
          targetProduct.investors = Number(targetProduct.investors || 0) + 1;
        }
        await manager.save(InvestmentProduct, targetProduct);
      }

      await this.ownershipService.addShares(
        fullInvestment.investor,
        asset,
        Number(fullInvestment.units),
        manager,
        targetProduct?.id ?? fullInvestment.productId ?? null,
        `inv:${investmentId}:${normalizedHash}`,
      );

      investment.status = InvestmentStatus.CONFIRMED;
      investment.txHash = normalizedHash;
      investment.blockNumber = String(blockNumber);
      investment.blockHash = blockHash ?? undefined;
      investment.failureReason = undefined;
      investment.failedAt = undefined;
      investment.confirmedAt = new Date();

      await manager.save(Investment, investment);
      return true;
    });
  }

  async failUserInvestment(
    userId: string,
    investmentId: string,
    reason: string,
  ) {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['investor', 'investor.user'],
    });

    if (!investment) {
      throw new NotFoundException('Investment not found.');
    }

    if (investment.investor?.user?.id !== userId) {
      throw new ForbiddenException(
        'You are not authorized to modify this investment.',
      );
    }

    await this.handleInvestmentFailure(investmentId, reason);

    const updated = await this.investmentRepo.findOne({
      where: { id: investmentId },
    });

    return {
      success: true,
      investmentId,
      status: updated?.status ?? InvestmentStatus.FAILED,
      reason,
    };
  }

  private async failVerification(investmentId: string, reason: string) {
    await this.handleInvestmentFailure(investmentId, reason);

    return {
      success: false,
      investmentId,
      status: InvestmentStatus.FAILED,
      reason,
    };
  }

  async handleInvestmentFailure(
    investmentId: string,
    reason: string,
  ): Promise<void> {
    let investorUserId: string | null = null;
    let assetTitle: string | null = null;

    await this.investmentRepo.manager.transaction(async (manager) => {
      const investment = await manager.findOne(Investment, {
        where: { id: investmentId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!investment) {
        return;
      }

      if (
        investment.status === InvestmentStatus.CONFIRMED ||
        investment.status === InvestmentStatus.FAILED
      ) {
        return;
      }

      const fullInvestment = await manager.findOne(Investment, {
        where: { id: investmentId },
        relations: ['asset', 'investor', 'investor.user'],
      });

      if (fullInvestment?.investor?.user?.id) {
        investorUserId = fullInvestment.investor.user.id;
        assetTitle = fullInvestment.asset?.title || 'Property Asset';
      }

      if (fullInvestment?.asset?.id) {
        const token = await this.findLockedTrancheToken(
          manager,
          fullInvestment.asset.id,
          investment.productId,
        );

        if (token) {
          const unitsToRestore = Math.max(0, Number(investment.units || 0));
          token.availableShares =
            Number(token.availableShares || 0) + unitsToRestore;

          await manager.save(AssetToken, token);
        }
      }

      investment.status = InvestmentStatus.FAILED;
      investment.failureReason = reason;
      investment.failedAt = new Date();

      await manager.save(Investment, investment);

      this.logger.warn(`Investment ${investmentId} failed: ${reason}`);
    });

    if (investorUserId) {
      try {
        await this.notificationOrchestrator.buildAndSave(
          investorUserId,
          'investment.failed',
          {
            title: 'Investment Failed',
            message: `Your investment in "${assetTitle}" could not be completed. Reason: ${reason}`,
            reason,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to dispatch failure notification: ${this.formatError(err)}`,
        );
      }
    }
  }

  async confirmInvestment(id: string): Promise<Investment> {
    const investment = await this.investmentRepo.findOne({
      where: { id },
    });

    if (!investment) {
      throw new NotFoundException(`Investment with ID ${id} not found`);
    }

    if (investment.expectedCalldata) {
      throw new BadRequestException(
        'On-chain investments cannot be manually confirmed by an administrator.',
      );
    }

    if (
      investment.status === InvestmentStatus.CONFIRMED ||
      investment.status === InvestmentStatus.PROCESSING
    ) {
      return investment;
    }

    await this.investmentQueue.add('process-investment', {
      investmentId: id,
    });

    return investment;
  }

  async getMyInvestments(userId: string): Promise<InvestmentListItem[]> {
    const investments = await this.investmentRepo.find({
      where: {
        investor: {
          user: { id: userId },
        },
      },
      relations: ['asset', 'asset.products', 'investor', 'investor.user'],
      order: { createdAt: 'DESC' },
    });

    return Promise.all(
      investments.map(async (inv): Promise<InvestmentListItem> => {
        const asset = inv.asset as AssetWithStablecoin | undefined;
        const products: InvestmentProduct[] = Array.isArray(asset?.products)
          ? asset.products
          : [];

        const matchedProduct =
          inv.product ||
          (inv.productId
            ? products.find((p) => String(p.id) === String(inv.productId))
            : null) ||
          (inv.expectedTokenAddress
            ? products.find(
                (p) =>
                  p.tokenAddress &&
                  String(p.tokenAddress).toLowerCase() ===
                    String(inv.expectedTokenAddress).toLowerCase(),
              )
            : null) ||
          null;

        const assetDists =
          asset?.id && inv.investor?.id
            ? await this.distributionRepo.find({
                where: {
                  asset: { id: asset.id },
                  investor: { id: inv.investor.id },
                },
                order: { createdAt: 'DESC' },
              })
            : [];

        const activeDist =
          assetDists.find((d) => {
            if (matchedProduct?.id && d.productId) {
              return String(d.productId) === String(matchedProduct.id);
            }
            return false;
          }) || null;

        let merkleProof: unknown[] = [];

        if (Array.isArray(activeDist?.merkleProof)) {
          merkleProof = activeDist.merkleProof;
        } else if (typeof activeDist?.merkleProof === 'string') {
          try {
            const parsed: unknown = JSON.parse(activeDist.merkleProof);
            merkleProof = Array.isArray(parsed) ? parsed : [];
          } catch {
            merkleProof = [];
          }
        }

        const trancheName = matchedProduct?.productName || null;
        const investorProfile = inv.investor as
          | (InvestorProfile & { distributionMode?: string })
          | undefined;

        return {
          ...(inv as unknown as Record<string, unknown>),
          id: inv.id,
          productId: matchedProduct?.id ?? inv.productId ?? null,
          productName: trancheName,
          trancheName,
          assetTitle: asset?.title,
          asset: asset ? { title: asset.title } : undefined,
          amountInvested: inv.amount,
          roi: matchedProduct?.expectedYield ?? asset?.targetRoi ?? 12.5,
          image: asset?.imageUrl,
          distributionMode:
            activeDist?.distributionMode ||
            investorProfile?.distributionMode ||
            'ON_CHAIN',
          batchId: activeDist?.batchId || null,
          status: inv.status,
          merkleProof,
          date: inv.createdAt,
          createdAt: inv.createdAt,
          distribution: activeDist
            ? {
                batchId: activeDist.batchId || null,
                distributionMode: activeDist.distributionMode || 'ON_CHAIN',
                merkleProof,
                status: activeDist.status,
              }
            : undefined,
        };
      }),
    );
  }

  async getByUser(userId: string): Promise<Investment[]> {
    return this.investmentRepo.find({
      where: {
        investor: {
          user: { id: userId },
        },
      },
      relations: ['investor', 'asset'],
    });
  }

  async getLiveStatus(id: string, userId: string) {
    const investment = await this.investmentRepo.findOne({
      where: { id },
      relations: ['investor', 'investor.user'],
    });

    if (!investment) {
      throw new NotFoundException(`Investment with ID ${id} not found`);
    }

    if (investment.investor?.user?.id !== userId) {
      throw new ForbiddenException(
        'You are not authorized to view this investment.',
      );
    }

    return {
      id: investment.id,
      status: investment.status,
      txHash: investment.txHash || null,
      failureReason: investment.failureReason || null,
      blockNumber: investment.blockNumber || null,
      confirmedAt: investment.confirmedAt || null,
    };
  }

  async getTotalByAsset(assetId: string): Promise<number> {
    const result = (await this.investmentRepo
      .createQueryBuilder('i')
      .select('SUM(i.amount)', 't')
      .where('i.assetId = :assetId', { assetId })
      .andWhere('i.status = :status', { status: InvestmentStatus.CONFIRMED })
      .getRawOne()) as { t?: string | number | null } | undefined;

    return Number(result?.t) || 0;
  }

  async getTotalInvested(): Promise<number> {
    const result = (await this.investmentRepo
      .createQueryBuilder('i')
      .select('SUM(CAST(i.amount AS FLOAT))', 't')
      .where('i.status = :status', { status: InvestmentStatus.CONFIRMED })
      .getRawOne()) as { t?: string | number | null } | undefined;

    return result?.t ? parseFloat(String(result.t)) : 0;
  }

  async countUniqueInvestors(): Promise<number> {
    const result = (await this.investmentRepo
      .createQueryBuilder('i')
      .select('COUNT(DISTINCT(i.investorId))', 'c')
      .where('i.status = :status', { status: InvestmentStatus.CONFIRMED })
      .getRawOne()) as { c?: string | number | null } | undefined;

    return parseInt(String(result?.c || '0'), 10);
  }

  async executeBlockchainTransfer(investmentId: string): Promise<string> {
    const investment = await this.investmentRepo.findOne({
      where: { id: investmentId },
      relations: ['asset', 'asset.products', 'investor', 'investor.user'],
    });

    if (!investment) {
      throw new NotFoundException('Investment record not found');
    }

    const targetProduct = this.resolveTargetProduct(
      investment.asset,
      investment.expectedTokenAddress,
      investment.productId,
    );
    const tokenAddress =
      investment.expectedTokenAddress || targetProduct?.tokenAddress;
    const treasuryAddress =
      investment.expectedVaultAddress || targetProduct?.treasuryAddress;

    if (
      !tokenAddress ||
      !treasuryAddress ||
      !investment.investor?.user?.walletAddress
    ) {
      throw new InternalServerErrorException(
        'Missing blockchain configuration.',
      );
    }

    const tokenQb = this.assetTokenRepo
      .createQueryBuilder('token')
      .where('token.assetId = :assetId', { assetId: investment.asset.id });

    if (targetProduct?.id) {
      tokenQb.andWhere('token.productId = :productId', {
        productId: targetProduct.id,
      });
    }

    const assetToken =
      (await tokenQb.getOne()) as AssetTokenWithDecimals | null;

    const rawDecimals = Number(assetToken?.decimals);
    const decimals = Number.isInteger(rawDecimals) ? rawDecimals : 18;

    if (!Number.isInteger(rawDecimals)) {
      this.logger.warn(
        `Asset token decimals not explicitly configured for asset ${investment.asset.id}. Defaulting to 18.`,
      );
    }

    const receipt = (await this.blockchainService.transferFromTreasuryVault(
      tokenAddress,
      treasuryAddress,
      investment.investor.user.walletAddress,
      investment.units.toString(),
      decimals,
      investment.id,
    )) as BlockchainTransferReceipt | null;

    if (!receipt) {
      throw new InternalServerErrorException(
        'Blockchain transaction receipt not found.',
      );
    }

    const txHash = receipt.hash || receipt.transactionHash;

    if (!txHash || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
      throw new InternalServerErrorException(
        `Invalid transaction hash: ${txHash}`,
      );
    }

    return txHash.toLowerCase();
  }

  private calculateShares(amount: number, sharePrice: number): number {
    const raw = amount / sharePrice;
    const shares = Math.round(raw * 10000) / 10000;

    if (!Number.isFinite(shares) || shares <= 0) {
      throw new BadRequestException('Calculated investment units are invalid.');
    }

    return shares;
  }

  private getBlockchainChainId(): number {
    const configured = this.configService.get<string>('BLOCKCHAIN_CHAIN_ID');
    const chainId = Number(configured || '31337');

    if (!Number.isInteger(chainId) || chainId <= 0) {
      throw new InternalServerErrorException('Invalid BLOCKCHAIN_CHAIN_ID.');
    }

    return chainId;
  }

  private findStablecoinDepositedEvent(
    receipt: ethers.TransactionReceipt,
    vaultAddress: string,
  ): ethers.LogDescription | null {
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== vaultAddress.toLowerCase()) {
        continue;
      }

      try {
        const parsed = this.vaultInterface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });

        if (parsed?.name === 'StablecoinDeposited') {
          return parsed;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  private findERC20Transfer(
    receipt: ethers.TransactionReceipt,
    tokenAddress: string,
    fromAddress: string,
    toAddress: string,
  ): {
    amount: bigint;
  } | null {
    const matches: { amount: bigint }[] = [];

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== tokenAddress.toLowerCase()) {
        continue;
      }

      try {
        const parsed = this.erc20Interface.parseLog({
          topics: [...log.topics],
          data: log.data,
        });

        if (parsed?.name !== 'Transfer') {
          continue;
        }

        const from = String(parsed.args[0]);
        const to = String(parsed.args[1]);
        const amount = BigInt(String(parsed.args[2]));

        if (
          from.toLowerCase() === fromAddress.toLowerCase() &&
          to.toLowerCase() === toAddress.toLowerCase() &&
          amount > 0n
        ) {
          matches.push({ amount });
        }
      } catch {
        continue;
      }
    }

    if (matches.length !== 1) {
      return null;
    }

    return matches[0];
  }
}
