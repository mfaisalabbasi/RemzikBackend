import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, In } from 'typeorm';
import { ethers } from 'ethers';
import { Trade, SettlementMode } from './trade.entity';
import { TradeStatus } from './enums/trade-status.enum';
import { TradeLockService } from './trade-lock.service';
import { OwnershipService } from 'src/ownership/ownership.service';
import { WalletService } from 'src/wallet/wallet.service';
import { ListingStatus } from '../listing/enums/listing-status.enum';
import { InvestorProfile } from 'src/investor/investor.entity';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { AuditService } from 'src/audit/audit.service';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { CreateTradeDto } from './dto/create-trade.dto';
import { EscrowService } from 'src/escrow/escrow.service';
import { Escrow } from 'src/escrow/escrow.entity';
import { SecondaryMarketListing } from '../listing/listing.entity';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { Mutex } from 'async-mutex';
import { ConfigService } from '@nestjs/config';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

interface TraderUserLike {
  id?: string;
  walletAddress?: string | null;
  wallet_address?: string | null;
}

const ERC20_TRANSFER_INTERFACE = new ethers.Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);

const PENDING_LISTING_TTL_MS = 10 * 60 * 1000;

@Injectable()
export class TradeService {
  private readonly logger = new Logger(TradeService.name);
  private readonly settlementMutex = new Mutex();

  constructor(
    @InjectRepository(Trade)
    private readonly tradeRepo: Repository<Trade>,
    private readonly ownershipService: OwnershipService,
    private readonly walletService: WalletService,
    private readonly tradeLockService: TradeLockService,
    private readonly auditService: AuditService,
    private readonly escrowService: EscrowService,
    private readonly blockchainService: BlockchainService,
    private readonly configService: ConfigService,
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

  private parseFixedUnits(value: number, decimals: number): bigint {
    if (!Number.isFinite(value) || value <= 0) {
      throw new BadRequestException(
        'Invalid numeric amount for units conversion.',
      );
    }
    return ethers.parseUnits(value.toFixed(decimals), decimals);
  }

  private async assertTraderWhitelisted(
    user: TraderUserLike | null | undefined,
    roleLabel: 'buyer' | 'seller',
  ): Promise<void> {
    if (!user?.id) {
      throw new NotFoundException(
        `Associated ${roleLabel} user account not found.`,
      );
    }

    const walletAddress = String(
      user.walletAddress || user.wallet_address || '',
    ).trim();

    if (!walletAddress || !ethers.isAddress(walletAddress)) {
      throw new BadRequestException(
        `A valid verified wallet address is required for ${roleLabel} secondary market activity.`,
      );
    }

    const isWhitelisted =
      await this.blockchainService.isVerified(walletAddress);
    if (!isWhitelisted) {
      throw new ForbiddenException(
        `${roleLabel === 'buyer' ? 'Buyer' : 'Seller'} wallet is not whitelisted on the identity registry.`,
      );
    }
  }

  private resolveTargetProduct(
    asset: Asset | null | undefined,
    productId?: string | null,
    expectedTokenAddress?: string | null,
  ): InvestmentProduct | undefined {
    const products = Array.isArray(asset?.products) ? asset.products : [];
    if (products.length === 0) return undefined;

    if (productId) {
      const byId = products.find((p) => p.id === productId);
      if (byId) return byId;
    }

    if (expectedTokenAddress) {
      const byAddress = products.find(
        (p) =>
          p.tokenAddress &&
          p.tokenAddress.toLowerCase() === expectedTokenAddress.toLowerCase(),
      );
      if (byAddress) return byAddress;
    }

    return (
      [...products]
        .filter((p) => Boolean(p.tokenAddress))
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )[0] ||
      [...products].sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )[0]
    );
  }

  private resolveTokenAddress(
    asset: Asset | null | undefined,
    productId?: string | null,
    expectedTokenAddress?: string | null,
  ): string | undefined {
    if (expectedTokenAddress) return expectedTokenAddress;
    const targetProduct = this.resolveTargetProduct(
      asset,
      productId,
      expectedTokenAddress,
    );
    return targetProduct?.tokenAddress ?? undefined;
  }

  private hasBuyerTokenTransfer(
    receipt: ethers.TransactionReceipt,
    tokenAddress: string | undefined,
    buyerWallet: string | null | undefined,
    sellerWallet?: string | null,
    expectedMinAmount?: bigint,
  ): boolean {
    if (!tokenAddress || !buyerWallet) return false;
    const normalizedToken = tokenAddress.toLowerCase();
    const normalizedBuyer = buyerWallet.toLowerCase();
    const normalizedSeller = sellerWallet ? sellerWallet.toLowerCase() : null;

    let marketplaceAddress: string | null = null;
    try {
      const mp = this.blockchainService.getMarketplaceAddress();
      if (mp && ethers.isAddress(mp)) {
        marketplaceAddress = mp.toLowerCase();
      }
    } catch {
      marketplaceAddress = null;
    }

    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== normalizedToken) continue;
      try {
        const parsed = ERC20_TRANSFER_INTERFACE.parseLog({
          topics: [...log.topics],
          data: log.data,
        });
        if (parsed?.name !== 'Transfer') continue;
        const from = String(parsed.args[0]).toLowerCase();
        const to = String(parsed.args[1]).toLowerCase();
        const value = BigInt(String(parsed.args[2]));

        if (to !== normalizedBuyer || value <= 0n) continue;
        if (expectedMinAmount !== undefined && value < expectedMinAmount) {
          continue;
        }

        const isAllowedSender =
          (marketplaceAddress !== null && from === marketplaceAddress) ||
          (normalizedSeller !== null && from === normalizedSeller);

        if (marketplaceAddress || normalizedSeller) {
          if (!isAllowedSender) continue;
        }

        return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async reconcileStalePendingListing(
    manager: EntityManager,
    listing: SecondaryMarketListing,
  ): Promise<void> {
    if (
      listing.status !== ListingStatus.PENDING ||
      listing.blockchainStatus === 'CANCELLED'
    ) {
      return;
    }

    const activeTrades = await manager.find(Trade, {
      where: {
        listingId: listing.id,
        status: In([
          TradeStatus.PENDING,
          TradeStatus.LOCKED,
          TradeStatus.DISPUTED,
        ]),
      },
      order: { executedAt: 'DESC' },
    });

    const cutoff = Date.now() - PENDING_LISTING_TTL_MS;
    const hasFreshTrade = activeTrades.some((t) => {
      const ts = t.executedAt ? new Date(t.executedAt).getTime() : 0;
      return ts >= cutoff;
    });

    if (!hasFreshTrade) {
      for (const staleTrade of activeTrades) {
        staleTrade.status = TradeStatus.CANCELLED;
        await manager.save(Trade, staleTrade);
      }
      listing.status = ListingStatus.ACTIVE;
      await manager.save(SecondaryMarketListing, listing);
      this.logger.warn(
        `Reconciled stale PENDING listing ${listing.id} back to ACTIVE.`,
      );
    }
  }

  private async validateTradePriceBand(params: {
    tokenAddress: string | undefined;
    listingPricePerUnit: number;
    referenceUnitPrice: number;
  }): Promise<void> {
    const { tokenAddress, listingPricePerUnit, referenceUnitPrice } = params;

    if (referenceUnitPrice > 0) {
      const minAllowed = referenceUnitPrice * 0.89;
      const maxAllowed = referenceUnitPrice * 1.11;
      if (
        listingPricePerUnit < minAllowed ||
        listingPricePerUnit > maxAllowed
      ) {
        throw new BadRequestException(
          `Trade rejected: Price ${listingPricePerUnit} outside permitted tranche band (${minAllowed.toFixed(4)} - ${maxAllowed.toFixed(4)}).`,
        );
      }
    }

    if (!tokenAddress || !this.blockchainService.getPriceOracleAddress()) {
      return;
    }

    try {
      const { min, max } =
        await this.blockchainService.getPriceBand(tokenAddress);
      if (min > 0n && max > min) {
        const price18 = ethers.parseUnits(listingPricePerUnit.toFixed(6), 18);
        const buffer = min / 100n;
        const effectiveMin = min > buffer ? min - buffer : 0n;
        const effectiveMax = max + buffer;

        if (price18 < effectiveMin || price18 > effectiveMax) {
          this.logger.warn(
            `Oracle band mismatch | token=${tokenAddress} price18=${price18} min=${effectiveMin} max=${effectiveMax}`,
          );
          throw new BadRequestException(
            'Trade rejected: Price outside permitted oracle band.',
          );
        }
      }
    } catch (oracleErr: unknown) {
      if (oracleErr instanceof BadRequestException) throw oracleErr;
      this.logger.warn(
        `Oracle band skipped for ${tokenAddress}: ${this.formatError(oracleErr)}`,
      );
    }
  }

  async createTrade(
    seller: InvestorProfile,
    dto: CreateTradeDto,
  ): Promise<Trade> {
    await this.assertTraderWhitelisted(seller?.user, 'seller');

    const productId = dto.productId ?? null;
    const ownedUnits = await this.ownershipService.getUserUnitsForAsset(
      seller.user.id,
      dto.assetId,
      productId,
    );
    if (Number(ownedUnits) < Number(dto.units)) {
      throw new BadRequestException(
        `Insufficient units. You own ${ownedUnits}`,
      );
    }

    const trade = this.tradeRepo.create({
      seller,
      asset: { id: dto.assetId } as Asset,
      product: productId ? ({ id: productId } as InvestmentProduct) : null,
      productId,
      units: dto.units,
      pricePerUnit: dto.pricePerUnit,
      totalPrice: Number(dto.units) * Number(dto.pricePerUnit),
      status: TradeStatus.PENDING,
      settlementMode: SettlementMode.OFF_CHAIN,
    });

    return this.tradeRepo.save(trade);
  }

  async createTradeIntent(
    listingId: string,
    buyer: InvestorProfile,
    settlementMode: 'OFF_CHAIN' | 'ON_CHAIN' = 'ON_CHAIN',
    idempotencyKey?: string,
  ) {
    await this.assertTraderWhitelisted(buyer?.user, 'buyer');
    const normalizedKey = idempotencyKey?.trim()
      ? idempotencyKey.trim().slice(0, 128)
      : null;

    if (!this.tradeLockService.lock(listingId)) {
      throw new BadRequestException('Transaction in progress...');
    }

    try {
      const result = await this.tradeRepo.manager.transaction(
        async (manager: EntityManager) => {
          if (normalizedKey) {
            const existingByKey = await manager.findOne(Trade, {
              where: { buyerId: buyer.id, idempotencyKey: normalizedKey },
              lock: { mode: 'pessimistic_write' },
            });
            if (existingByKey) {
              return {
                success: true,
                tradeId: existingByKey.id,
                productId: existingByKey.productId,
                tokenAddress: null,
                status: existingByKey.status,
                settlementMode: existingByKey.settlementMode,
                listingId: existingByKey.listingId,
                totalPrice: Number(existingByKey.totalPrice),
                sellerUserId: undefined,
                idempotentReplay: true,
              };
            }
          }

          const listing = await manager
            .getRepository(SecondaryMarketListing)
            .createQueryBuilder('listing')
            .setLock('pessimistic_write')
            .where('listing.id = :listingId', { listingId })
            .getOne();

          if (!listing) {
            throw new BadRequestException('Listing is no longer active.');
          }

          await this.reconcileStalePendingListing(manager, listing);

          if (
            listing.status !== ListingStatus.ACTIVE ||
            listing.blockchainStatus === 'CANCELLED'
          ) {
            throw new BadRequestException('Listing is no longer active.');
          }

          const asset = await manager.findOne(Asset, {
            where: { id: listing.assetId },
            relations: ['products'],
          });

          const listingProductId = listing.productId ?? null;
          const listingTokenAddress = listing.tokenAddress ?? null;
          const targetProduct = this.resolveTargetProduct(
            asset,
            listingProductId,
            listingTokenAddress,
          );
          const resolvedProductId =
            targetProduct?.id ?? listingProductId ?? null;
          const resolvedTokenAddress =
            listingTokenAddress || targetProduct?.tokenAddress || null;

          const sellerProfile = await this.ownershipService.getInvestorByUserId(
            listing.sellerId,
          );
          await this.assertTraderWhitelisted(sellerProfile?.user, 'seller');

          const totalPrice =
            Number(listing.unitsForSale) * Number(listing.pricePerUnit);

          const databaseWallet = buyer.user?.walletAddress;
          if (!databaseWallet || !ethers.isAddress(databaseWallet)) {
            throw new BadRequestException('Buyer wallet is not configured.');
          }

          const trade = manager.create(Trade, {
            buyerId: buyer.id,
            buyer,
            seller: sellerProfile,
            listingId: listing.id,
            asset: { id: listing.assetId } as Asset,
            product: resolvedProductId
              ? ({ id: resolvedProductId } as InvestmentProduct)
              : null,
            productId: resolvedProductId,
            units: Number(listing.unitsForSale),
            pricePerUnit: listing.pricePerUnit,
            totalPrice,
            status: TradeStatus.PENDING,
            settlementMode:
              settlementMode === 'ON_CHAIN'
                ? SettlementMode.ON_CHAIN
                : SettlementMode.OFF_CHAIN,
            ...(normalizedKey ? { idempotencyKey: normalizedKey } : {}),
            executedAt: new Date(),
          });

          const savedTrade = await manager.save(Trade, trade);

          listing.status = ListingStatus.PENDING;
          await manager.save(SecondaryMarketListing, listing);

          return {
            success: true,
            tradeId: savedTrade.id,
            productId: resolvedProductId,
            tokenAddress: resolvedTokenAddress,
            status: TradeStatus.PENDING,
            settlementMode: savedTrade.settlementMode,
            listingId: listing.id,
            totalPrice,
            sellerUserId: sellerProfile.user?.id,
            idempotentReplay: false,
          };
        },
      );

      if (!result.idempotentReplay) {
        try {
          await this.notificationOrchestrator.buildAndSave(
            buyer.user.id,
            'trade.intent_created',
            {
              title: 'Trade Intent Created',
              message: `Your trade intent for listing ${listingId} has been initialized.`,
              tradeId: result.tradeId,
              productId: result.productId,
              timestamp: new Date(),
            },
          );

          if (result.sellerUserId) {
            await this.notificationOrchestrator.buildAndSave(
              result.sellerUserId,
              'trade.intent_created',
              {
                title: 'Listing Pending Sale',
                message:
                  'A buyer has initiated a trade intent for your listing.',
                tradeId: result.tradeId,
                productId: result.productId,
                timestamp: new Date(),
              },
            );
          }
        } catch (err: unknown) {
          this.logger.error(
            `Failed to send trade intent notification: ${this.formatError(err)}`,
          );
        }
      }

      return result;
    } catch (error: unknown) {
      if (normalizedKey && this.isPgUniqueViolation(error)) {
        const existingByKey = await this.tradeRepo.findOne({
          where: { buyerId: buyer.id, idempotencyKey: normalizedKey },
        });
        if (existingByKey) {
          return {
            success: true,
            tradeId: existingByKey.id,
            productId: existingByKey.productId,
            tokenAddress: null,
            status: existingByKey.status,
            settlementMode: existingByKey.settlementMode,
            listingId: existingByKey.listingId,
            totalPrice: Number(existingByKey.totalPrice),
            sellerUserId: undefined,
            idempotentReplay: true,
          };
        }
      }
      throw error;
    } finally {
      this.tradeLockService.unlock(listingId);
    }
  }

  async submitOnChainTransaction(
    userId: string,
    tradeId: string,
    txHash: string,
  ) {
    if (!txHash || !ethers.isHexString(txHash, 32)) {
      throw new BadRequestException('Invalid transaction hash.');
    }

    const normalizedHash = txHash.trim().toLowerCase();

    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: ['buyer', 'buyer.user'],
    });

    if (!trade) {
      throw new NotFoundException('Trade intent record not found.');
    }

    if (trade.buyer?.user?.id !== userId) {
      throw new ForbiddenException(
        'Unauthorized to submit transaction for this trade.',
      );
    }

    if (trade.status === TradeStatus.COMPLETED) {
      if (trade.txHash?.toLowerCase() === normalizedHash) {
        return {
          success: true,
          tradeId,
          status: TradeStatus.COMPLETED,
          txHash: trade.txHash,
        };
      }
      throw new ConflictException(
        'Trade has already been completed with another transaction.',
      );
    }

    const existingByHash = await this.tradeRepo.findOne({
      where: { txHash: normalizedHash },
    });
    if (existingByHash && existingByHash.id !== tradeId) {
      throw new ConflictException(
        'Transaction hash is already associated with another trade.',
      );
    }

    await this.tradeRepo.manager.transaction(async (manager) => {
      const locked = await manager.findOne(Trade, {
        where: { id: tradeId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!locked) {
        throw new NotFoundException('Trade not found.');
      }

      if (locked.txHash && locked.txHash.toLowerCase() !== normalizedHash) {
        throw new ConflictException(
          'A different transaction hash is already linked to this trade.',
        );
      }

      locked.txHash = normalizedHash;
      locked.settlementMode = SettlementMode.ON_CHAIN;
      await manager.save(Trade, locked);
    });

    return {
      success: true,
      tradeId,
      status: trade.status,
      txHash: normalizedHash,
    };
  }

  async verifyOnChainTrade(tradeId: string, txHash: string) {
    const normalizedHash = txHash.trim().toLowerCase();

    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: [
        'buyer',
        'buyer.user',
        'seller',
        'seller.user',
        'asset',
        'asset.products',
        'product',
        'listing',
      ],
    });

    if (!trade) {
      throw new NotFoundException('Trade record not found.');
    }

    if (trade.status === TradeStatus.COMPLETED) {
      if (trade.txHash && trade.txHash.toLowerCase() !== normalizedHash) {
        throw new ConflictException(
          'Trade has already been completed with another transaction.',
        );
      }
      return {
        success: true,
        tradeId,
        status: TradeStatus.COMPLETED,
        txHash: trade.txHash,
      };
    }

    const existingByHash = await this.tradeRepo.findOne({
      where: { txHash: normalizedHash },
    });
    if (existingByHash && existingByHash.id !== tradeId) {
      if (existingByHash.status === TradeStatus.COMPLETED) {
        return {
          success: true,
          tradeId: existingByHash.id,
          status: TradeStatus.COMPLETED,
          txHash: existingByHash.txHash,
        };
      }
      throw new ConflictException(
        'Transaction hash is already associated with another trade.',
      );
    }

    const provider = this.blockchainService.getProvider();
    const receipt = await provider.getTransactionReceipt(normalizedHash);

    if (!receipt) {
      throw new BadRequestException('Transaction not mined yet.');
    }

    if (receipt.status !== 1) {
      throw new BadRequestException('On-chain trade transaction reverted.');
    }

    const resolvedProductId =
      trade.productId ??
      trade.product?.id ??
      trade.listing?.productId ??
      this.resolveTargetProduct(trade.asset)?.id ??
      null;
    const tokenAddress = this.resolveTokenAddress(
      trade.asset,
      resolvedProductId,
      trade.listing?.tokenAddress,
    );
    const buyerWallet = trade.buyer?.user?.walletAddress;
    const sellerWallet = trade.seller?.user?.walletAddress;
    const expectedMinWei = this.parseFixedUnits(Number(trade.units), 18);

    if (
      !this.hasBuyerTokenTransfer(
        receipt,
        tokenAddress,
        buyerWallet,
        sellerWallet,
        expectedMinWei,
      )
    ) {
      throw new BadRequestException(
        'On-chain receipt does not contain an ERC-20 Transfer of the tranche token to buyer.',
      );
    }

    const result = await this.tradeRepo.manager.transaction(
      async (manager: EntityManager) => {
        const lockedTrade = await manager.findOne(Trade, {
          where: { id: tradeId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!lockedTrade) {
          throw new NotFoundException('Trade not found.');
        }

        if (lockedTrade.status === TradeStatus.COMPLETED) {
          return {
            success: true,
            tradeId,
            status: TradeStatus.COMPLETED,
            txHash: lockedTrade.txHash,
            alreadyCompleted: true,
          };
        }

        if (
          lockedTrade.txHash &&
          lockedTrade.txHash.toLowerCase() !== normalizedHash
        ) {
          throw new ConflictException(
            'A different transaction hash is already linked to this trade.',
          );
        }

        await this.ownershipService.removeUnits(
          trade.seller.id,
          trade.asset.id,
          trade.units,
          manager,
          resolvedProductId,
        );

        await this.ownershipService.addUnits(
          trade.buyer,
          trade.asset.id,
          trade.units,
          manager,
          resolvedProductId,
        );

        lockedTrade.status = TradeStatus.COMPLETED;
        lockedTrade.productId = resolvedProductId;
        lockedTrade.txHash = normalizedHash;
        lockedTrade.settlementMode = SettlementMode.ON_CHAIN;
        const savedTrade = await manager.save(Trade, lockedTrade);

        const targetListingId = lockedTrade.listingId || trade.listingId;
        if (targetListingId) {
          await manager.update(
            SecondaryMarketListing,
            { id: targetListingId },
            { status: ListingStatus.SOLD },
          );
        }

        await this.auditService.log(
          {
            adminId: trade.buyer.user.id,
            targetId: savedTrade.id,
            action: AdminAction.TRADE_COMPLETED,
            reason: `On-chain atomic trade intent verified successfully (TX: ${normalizedHash}, productId: ${resolvedProductId || 'legacy'})`,
          },
          manager,
        );

        return {
          success: true,
          tradeId,
          productId: resolvedProductId,
          status: TradeStatus.COMPLETED,
          txHash: normalizedHash,
          alreadyCompleted: false,
        };
      },
    );

    if (!result.alreadyCompleted) {
      try {
        const assetTitle = trade.asset?.title || 'Asset Shares';
        if (trade.buyer?.user?.id) {
          await this.notificationOrchestrator.buildAndSave(
            trade.buyer.user.id,
            'trade.completed',
            {
              title: 'Trade Completed!',
              message: `You successfully purchased ${trade.units} units of "${assetTitle}".`,
              tradeId,
              productId: resolvedProductId,
              timestamp: new Date(),
            },
          );
        }

        if (trade.seller?.user?.id) {
          await this.notificationOrchestrator.buildAndSave(
            trade.seller.user.id,
            'trade.completed',
            {
              title: 'Units Sold Successfully',
              message: `You successfully sold ${trade.units} units of "${assetTitle}".`,
              tradeId,
              productId: resolvedProductId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send trade completion notification: ${this.formatError(err)}`,
        );
      }
    }

    return result;
  }

  async getLiveStatus(tradeId: string, userId: string): Promise<Trade> {
    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: [
        'buyer',
        'buyer.user',
        'seller',
        'seller.user',
        'asset',
        'product',
      ],
    });

    if (!trade) {
      throw new NotFoundException('Trade record not found.');
    }

    if (trade.buyer?.user?.id !== userId && trade.seller?.user?.id !== userId) {
      throw new ForbiddenException('Unauthorized to view this trade status.');
    }

    return trade;
  }

  async executeTrade(
    listingId: string,
    buyer: InvestorProfile,
    settlementMode: 'OFF_CHAIN' | 'ON_CHAIN' = 'OFF_CHAIN',
  ): Promise<Trade> {
    await this.assertTraderWhitelisted(buyer?.user, 'buyer');

    if (!this.tradeLockService.lock(listingId)) {
      throw new BadRequestException('Transaction in progress...');
    }
    try {
      return this.tradeRepo.manager.transaction(
        async (manager: EntityManager) => {
          const listing = await manager
            .getRepository(SecondaryMarketListing)
            .createQueryBuilder('listing')
            .setLock('pessimistic_write')
            .where('listing.id = :listingId', { listingId })
            .getOne();

          if (!listing) {
            throw new BadRequestException('Listing is no longer active');
          }

          await this.reconcileStalePendingListing(manager, listing);

          if (
            listing.status !== ListingStatus.ACTIVE ||
            listing.blockchainStatus === 'CANCELLED'
          ) {
            throw new BadRequestException('Listing is no longer active');
          }

          const asset = await manager.findOne(Asset, {
            where: { id: listing.assetId },
            relations: ['products'],
          });

          const listingProductId = listing.productId ?? null;
          const listingTokenAddress = listing.tokenAddress ?? null;
          const targetProduct = this.resolveTargetProduct(
            asset,
            listingProductId,
            listingTokenAddress,
          );
          const resolvedProductId =
            targetProduct?.id ?? listingProductId ?? null;
          const tokenAddress = this.resolveTokenAddress(
            asset,
            resolvedProductId,
            listingTokenAddress,
          );

          if (!asset) {
            throw new BadRequestException(
              'Asset not found for trade price validation.',
            );
          }

          const units = Number(listing.unitsForSale);
          const pricePerUnit = Number(listing.pricePerUnit);
          const totalPrice = units * pricePerUnit;

          if (
            !Number.isFinite(units) ||
            units <= 0 ||
            !Number.isFinite(pricePerUnit) ||
            pricePerUnit <= 0
          ) {
            throw new BadRequestException('Invalid purchase amount or price.');
          }

          const referenceUnitPrice = Number(
            targetProduct?.unitPrice ?? listing.pricePerUnit,
          );
          await this.validateTradePriceBand({
            tokenAddress,
            listingPricePerUnit: pricePerUnit,
            referenceUnitPrice,
          });

          const sellerProfile = await this.ownershipService.getInvestorByUserId(
            listing.sellerId,
          );
          await this.assertTraderWhitelisted(sellerProfile?.user, 'seller');

          if (settlementMode === 'ON_CHAIN') {
            const stablecoinAddress =
              this.configService.get<string>('DEFAULT_STABLECOIN_ADDRESS') ||
              this.configService.get<string>('NEXT_PUBLIC_STABLECOIN_ADDRESS');
            if (!stablecoinAddress) {
              throw new BadRequestException(
                'Stablecoin address is not configured.',
              );
            }
            const marketplaceAddress =
              this.blockchainService.getMarketplaceAddress();
            const requiredAllowanceWei = this.parseFixedUnits(totalPrice, 6);

            const buyerAllowance = await this.blockchainService.getAllowance(
              stablecoinAddress,
              buyer.user.walletAddress!,
              marketplaceAddress,
            );

            if (buyerAllowance < requiredAllowanceWei) {
              throw new BadRequestException(
                'Insufficient stablecoin allowance. Please approve the marketplace first.',
              );
            }

            const trade = manager.create(Trade, {
              buyerId: buyer.id,
              buyer,
              seller: sellerProfile,
              listingId: listing.id,
              asset: { id: listing.assetId } as Asset,
              product: resolvedProductId
                ? ({ id: resolvedProductId } as InvestmentProduct)
                : null,
              productId: resolvedProductId,
              units: Number(listing.unitsForSale),
              pricePerUnit: listing.pricePerUnit,
              totalPrice,
              status: TradeStatus.PENDING,
              settlementMode: SettlementMode.ON_CHAIN,
              executedAt: new Date(),
            });

            const savedTrade = await manager.save(trade);

            listing.status = ListingStatus.PENDING;
            await manager.save(SecondaryMarketListing, listing);

            await this.auditService.log(
              {
                adminId: buyer.user.id,
                targetId: savedTrade.id,
                action: AdminAction.TRADE_COMPLETED,
                reason: `On-chain intent trade initialized (productId: ${resolvedProductId || 'legacy'}), awaiting transaction submission.`,
              },
              manager,
            );

            return savedTrade;
          }

          const buyerBalance = await this.walletService.getBalance(
            buyer.user.id,
          );

          if (Number(buyerBalance) < totalPrice) {
            throw new BadRequestException('Insufficient balance.');
          }

          const trade = manager.create(Trade, {
            buyerId: buyer.id,
            buyer,
            seller: sellerProfile,
            listingId: listing.id,
            asset: { id: listing.assetId } as Asset,
            product: resolvedProductId
              ? ({ id: resolvedProductId } as InvestmentProduct)
              : null,
            productId: resolvedProductId,
            units: Number(listing.unitsForSale),
            pricePerUnit: listing.pricePerUnit,
            totalPrice,
            status: TradeStatus.LOCKED,
            settlementMode: SettlementMode.OFF_CHAIN,
            executedAt: new Date(),
          });

          const savedTrade = await manager.save(trade);
          await this.escrowService.createEscrow(
            {
              tradeId: savedTrade.id,
              buyerId: buyer.user.id,
              sellerId: listing.sellerId,
              amount: totalPrice,
              lockDays: 3,
            },
            manager,
          );

          listing.status = ListingStatus.PENDING;
          await manager.save(SecondaryMarketListing, listing);
          return savedTrade;
        },
      );
    } finally {
      this.tradeLockService.unlock(listingId);
    }
  }

  async syncOnChainTrade(
    listingId: string,
    buyer: InvestorProfile,
    txHash: string,
  ): Promise<Trade> {
    const normalizedHash = txHash.trim().toLowerCase();

    const existingByHash = await this.tradeRepo.findOne({
      where: { txHash: normalizedHash },
      relations: ['seller', 'buyer', 'asset', 'product'],
    });
    if (existingByHash && existingByHash.listingId !== listingId) {
      if (existingByHash.status === TradeStatus.COMPLETED) {
        return existingByHash;
      }
      throw new ConflictException(
        'Transaction hash is already associated with another listing trade.',
      );
    }

    const provider = this.blockchainService.getProvider();
    const receipt = await provider.getTransactionReceipt(normalizedHash);
    if (!receipt) {
      throw new BadRequestException('Transaction not mined yet.');
    }
    if (receipt.status !== 1) {
      throw new BadRequestException('On-chain trade transaction reverted.');
    }

    const result = await this.tradeRepo.manager.transaction(
      async (manager: EntityManager) => {
        const listing = await manager
          .getRepository(SecondaryMarketListing)
          .createQueryBuilder('listing')
          .setLock('pessimistic_write')
          .where('listing.id = :listingId', { listingId })
          .getOne();

        if (!listing) {
          throw new NotFoundException('Listing not found');
        }

        const lockedTrade = await manager.findOne(Trade, {
          where: { listingId, status: TradeStatus.PENDING },
          lock: { mode: 'pessimistic_write' },
        });

        let trade = lockedTrade
          ? await manager.findOne(Trade, {
              where: { id: lockedTrade.id },
              relations: [
                'seller',
                'buyer',
                'asset',
                'asset.products',
                'product',
                'seller.user',
                'buyer.user',
              ],
            })
          : await manager.findOne(Trade, {
              where: { txHash: normalizedHash },
              relations: [
                'seller',
                'buyer',
                'asset',
                'asset.products',
                'product',
                'seller.user',
                'buyer.user',
              ],
            });

        if (trade && trade.status === TradeStatus.COMPLETED) {
          if (trade.txHash && trade.txHash.toLowerCase() !== normalizedHash) {
            throw new ConflictException(
              'Trade has already been completed with another transaction.',
            );
          }
          return { saved: trade, alreadyCompleted: true };
        }

        const asset = await manager.findOne(Asset, {
          where: { id: listing.assetId },
          relations: ['products'],
        });

        const resolvedProductId =
          trade?.productId ??
          trade?.product?.id ??
          listing.productId ??
          this.resolveTargetProduct(asset, null, listing.tokenAddress)?.id ??
          null;
        const tokenAddress = this.resolveTokenAddress(
          asset,
          resolvedProductId,
          listing.tokenAddress,
        );
        const buyerWallet = buyer.user?.walletAddress;
        const sellerProfile = await this.ownershipService.getInvestorByUserId(
          listing.sellerId,
        );
        const sellerWallet = sellerProfile?.user?.walletAddress;
        const expectedMinWei = this.parseFixedUnits(
          Number(listing.unitsForSale),
          18,
        );

        if (
          !this.hasBuyerTokenTransfer(
            receipt,
            tokenAddress,
            buyerWallet,
            sellerWallet,
            expectedMinWei,
          )
        ) {
          throw new BadRequestException(
            'On-chain receipt does not contain an ERC-20 Transfer of the tranche token to buyer.',
          );
        }

        const totalPrice =
          Number(listing.unitsForSale) * Number(listing.pricePerUnit);

        if (!trade) {
          const created = manager.create(Trade, {
            buyerId: buyer.id,
            buyer,
            seller: sellerProfile,
            listingId: listing.id,
            asset: { id: listing.assetId } as Asset,
            product: resolvedProductId
              ? ({ id: resolvedProductId } as InvestmentProduct)
              : null,
            productId: resolvedProductId,
            units: Number(listing.unitsForSale),
            pricePerUnit: listing.pricePerUnit,
            totalPrice,
            status: TradeStatus.PENDING,
            settlementMode: SettlementMode.ON_CHAIN,
            executedAt: new Date(),
          });
          trade = await manager.save(Trade, created);
        }

        trade.status = TradeStatus.COMPLETED;
        trade.productId = resolvedProductId;
        trade.txHash = normalizedHash;
        trade.settlementMode = SettlementMode.ON_CHAIN;
        const saved = await manager.save(Trade, trade);

        await this.ownershipService.removeUnits(
          sellerProfile.id,
          listing.assetId,
          Number(listing.unitsForSale),
          manager,
          resolvedProductId,
        );

        await this.ownershipService.addUnits(
          buyer,
          listing.assetId,
          Number(listing.unitsForSale),
          manager,
          resolvedProductId,
        );

        listing.status = ListingStatus.SOLD;
        await manager.save(SecondaryMarketListing, listing);

        await this.auditService.log(
          {
            adminId: buyer.user.id,
            targetId: saved.id,
            action: AdminAction.TRADE_COMPLETED,
            reason: `On-chain atomic trade synced successfully via indexer (TX: ${normalizedHash}, productId: ${resolvedProductId || 'legacy'})`,
          },
          manager,
        );

        return { saved, alreadyCompleted: false };
      },
    );

    if (!result.alreadyCompleted) {
      try {
        if (buyer?.user?.id) {
          await this.notificationOrchestrator.buildAndSave(
            buyer.user.id,
            'trade.completed',
            {
              title: 'Trade Synced & Completed',
              message:
                'Your on-chain trade has been successfully synced and completed.',
              tradeId: result.saved.id,
              productId: result.saved.productId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send sync trade notification: ${this.formatError(err)}`,
        );
      }
    }

    return result.saved;
  }

  async settleTrade(tradeId: string, currentUserId: string): Promise<Trade> {
    const tradeResult = await this.settlementMutex.runExclusive(async () => {
      const trade = await this.tradeRepo.findOne({
        where: { id: tradeId },
        relations: [
          'seller',
          'seller.user',
          'buyer',
          'buyer.user',
          'asset',
          'asset.products',
          'product',
          'listing',
        ],
      });

      if (!trade || trade.buyer.user.id !== currentUserId)
        throw new BadRequestException('Unauthorized or trade not found');
      if (trade.status === TradeStatus.COMPLETED) {
        return {
          savedTxTrade: trade,
          buyerUserId: trade.buyer?.user?.id,
          sellerUserId: trade.seller?.user?.id,
          assetTitle: trade.asset?.title || 'Asset',
          productId: trade.productId ?? null,
          alreadyCompleted: true,
        };
      }
      if (
        trade.status !== TradeStatus.LOCKED &&
        trade.status !== TradeStatus.PENDING
      )
        throw new BadRequestException(
          `Cannot settle trade in ${trade.status} status`,
        );

      const resolvedProductId =
        trade.productId ??
        trade.product?.id ??
        trade.listing?.productId ??
        this.resolveTargetProduct(trade.asset)?.id ??
        null;
      const tokenAddress = this.resolveTokenAddress(
        trade.asset,
        resolvedProductId,
        trade.listing?.tokenAddress,
      );
      const tokenDecimals = tokenAddress
        ? await this.blockchainService
            .getTokenDecimals(tokenAddress)
            .catch(() => 18)
        : 18;
      const scaledUnitsRaw = ethers
        .parseUnits(Number(trade.units).toString(), tokenDecimals)
        .toString();

      this.logger.log(
        `Settling trade ${trade.id} | listing=${trade.listingId} units=${trade.units} decimals=${tokenDecimals} scaled=${scaledUnitsRaw}`,
      );

      const receipt = await this.blockchainService.settleTrade(
        trade.listingId,
        trade.seller.user.walletAddress!,
        trade.buyer.user.walletAddress!,
        scaledUnitsRaw,
        trade.id,
      );

      if (!receipt || receipt.status !== 1) {
        throw new BadRequestException(
          'On-chain settlement transaction did not confirm successfully.',
        );
      }

      const expectedMinWei = this.parseFixedUnits(
        Number(trade.units),
        tokenDecimals,
      );
      if (
        tokenAddress &&
        !this.hasBuyerTokenTransfer(
          receipt,
          tokenAddress,
          trade.buyer.user.walletAddress,
          trade.seller.user.walletAddress,
          expectedMinWei,
        )
      ) {
        throw new BadRequestException(
          'Settlement receipt missing ERC-20 Transfer of tranche token to buyer wallet.',
        );
      }

      const normalizedTxHash = String(receipt.hash || '')
        .trim()
        .toLowerCase();

      return this.tradeRepo.manager.transaction(async (manager) => {
        const txTrade = await manager.findOne(Trade, {
          where: { id: tradeId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!txTrade) throw new NotFoundException('Trade not found.');
        if (txTrade.status === TradeStatus.COMPLETED) {
          return {
            savedTxTrade: txTrade,
            buyerUserId: trade.buyer?.user?.id,
            sellerUserId: trade.seller?.user?.id,
            assetTitle: trade.asset?.title || 'Asset',
            productId: resolvedProductId,
            alreadyCompleted: true,
          };
        }

        const escrow = await manager.findOne(Escrow, { where: { tradeId } });
        if (escrow) {
          await this.escrowService.releaseEscrow(escrow.id, manager);
        } else {
          await this.walletService.creditAvailable(
            trade.seller.user.id,
            trade.totalPrice,
            manager,
          );
        }

        await this.ownershipService.removeUnits(
          trade.seller.id,
          trade.asset.id,
          trade.units,
          manager,
          resolvedProductId,
        );
        await this.ownershipService.addUnits(
          trade.buyer,
          trade.asset.id,
          trade.units,
          manager,
          resolvedProductId,
        );

        txTrade.status = TradeStatus.COMPLETED;
        txTrade.productId = resolvedProductId;
        txTrade.txHash = normalizedTxHash || null;
        txTrade.settlementMode = SettlementMode.OFF_CHAIN;
        const savedTxTrade = await manager.save(Trade, txTrade);

        await manager.update(
          SecondaryMarketListing,
          { id: trade.listingId },
          { status: ListingStatus.SOLD },
        );

        await this.auditService.log(
          {
            adminId: currentUserId,
            targetId: trade.id,
            action: AdminAction.TRADE_COMPLETED,
            reason: `Off-chain trade escrow settlement finalized on-chain (TX: ${normalizedTxHash}, productId: ${resolvedProductId || 'legacy'}).`,
          },
          manager,
        );

        return {
          savedTxTrade,
          buyerUserId: trade.buyer?.user?.id,
          sellerUserId: trade.seller?.user?.id,
          assetTitle: trade.asset?.title || 'Asset',
          productId: resolvedProductId,
          alreadyCompleted: false,
        };
      });
    });

    if (!tradeResult.alreadyCompleted) {
      try {
        if (tradeResult.buyerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            tradeResult.buyerUserId,
            'trade.completed',
            {
              title: 'Escrow Settlement Completed',
              message: `Your trade for "${tradeResult.assetTitle}" has been settled.`,
              tradeId,
              productId: tradeResult.productId,
              timestamp: new Date(),
            },
          );
        }
        if (tradeResult.sellerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            tradeResult.sellerUserId,
            'trade.completed',
            {
              title: 'Escrow Released & Paid',
              message:
                'Funds for your sold asset units have been released to your account.',
              tradeId,
              productId: tradeResult.productId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send escrow settlement notification: ${this.formatError(err)}`,
        );
      }
    }

    return tradeResult.savedTxTrade;
  }

  async getTrades(): Promise<Trade[]> {
    return this.tradeRepo.find({
      relations: ['seller', 'buyer', 'asset', 'product'],
      order: { executedAt: 'DESC' },
    });
  }

  async getUserTrades(userId: string): Promise<Trade[]> {
    return this.tradeRepo.find({
      where: [
        { buyer: { user: { id: userId } }, status: TradeStatus.LOCKED },
        { seller: { user: { id: userId } }, status: TradeStatus.LOCKED },
        { buyer: { user: { id: userId } }, status: TradeStatus.PENDING },
        { seller: { user: { id: userId } }, status: TradeStatus.PENDING },
        { buyer: { user: { id: userId } }, status: TradeStatus.DISPUTED },
        { seller: { user: { id: userId } }, status: TradeStatus.DISPUTED },
      ],
      relations: [
        'seller',
        'buyer',
        'asset',
        'product',
        'seller.user',
        'buyer.user',
        'listing',
        'listing.product',
      ],
      order: { executedAt: 'DESC' },
    });
  }

  async getTradeForDispute(tradeId: string): Promise<Trade> {
    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: ['buyer', 'seller', 'buyer.user', 'seller.user', 'product'],
    });
    if (!trade) throw new BadRequestException('Trade record not found');
    if (
      trade.status !== TradeStatus.LOCKED &&
      trade.status !== TradeStatus.PENDING &&
      trade.status !== TradeStatus.DISPUTED
    )
      throw new BadRequestException(
        'Only LOCKED, PENDING, or DISPUTED trades can be disputed.',
      );
    return trade;
  }

  async cancelTradeIntent(tradeId: string, userId: string) {
    return this.tradeRepo.manager.transaction(
      async (manager: EntityManager) => {
        const trade = await manager.findOne(Trade, {
          where: { id: tradeId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!trade) {
          throw new NotFoundException('Trade intent not found.');
        }

        const fullTrade = await manager.findOne(Trade, {
          where: { id: tradeId },
          relations: ['buyer', 'buyer.user'],
        });

        if (fullTrade?.buyer?.user?.id && fullTrade.buyer.user.id !== userId) {
          throw new ForbiddenException(
            'Unauthorized to cancel this trade intent.',
          );
        }

        if (trade.status !== TradeStatus.PENDING) {
          return { success: true, message: 'Trade is not in pending state.' };
        }

        trade.status = TradeStatus.CANCELLED;
        await manager.save(Trade, trade);

        if (trade.listingId) {
          const listing = await manager.findOne(SecondaryMarketListing, {
            where: { id: trade.listingId },
            lock: { mode: 'pessimistic_write' },
          });

          if (
            listing &&
            listing.status === ListingStatus.PENDING &&
            listing.blockchainStatus !== 'CANCELLED'
          ) {
            listing.status = ListingStatus.ACTIVE;
            await manager.save(SecondaryMarketListing, listing);
          }
        }

        this.logger.log(
          `Trade intent ${tradeId} cancelled and listing restored to ACTIVE.`,
        );
        return {
          success: true,
          message: 'Trade intent cancelled and listing restored.',
        };
      },
    );
  }
}
