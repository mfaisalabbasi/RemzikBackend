import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { ethers } from 'ethers';
import { Trade, SettlementMode } from './trade.entity';
import { TradeStatus } from './enums/trade-status.enum';
import { TradeLockService } from './trade-lock.service';
import { OwnershipService } from 'src/ownership/ownership.service';
import { WalletService } from 'src/wallet/wallet.service';
import { ListingStatus } from '../listing/enums/listing-status.enum';
import { InvestorProfile } from 'src/investor/investor.entity';
import { Asset } from 'src/asset/asset.entity';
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

  async createTrade(
    seller: InvestorProfile,
    dto: CreateTradeDto,
  ): Promise<Trade> {
    const ownedUnits = await this.ownershipService.getUserUnitsForAsset(
      seller.user.id,
      dto.assetId,
    );
    if (Number(ownedUnits) < Number(dto.units)) {
      throw new BadRequestException(
        `Insufficient units. You own ${ownedUnits}`,
      );
    }

    const trade = this.tradeRepo.create({
      seller,
      asset: { id: dto.assetId } as Asset,
      units: dto.units,
      pricePerUnit: dto.pricePerUnit,
      totalPrice: Number(dto.units) * Number(dto.pricePerUnit),
      status: TradeStatus.PENDING,
      settlementMode: SettlementMode.OFF_CHAIN,
    });

    return this.tradeRepo.save(trade);
  }

  // =========================================================
  // 1. CREATE ON-CHAIN TRADE INTENT (PENDING STATUS)
  // =========================================================
  async createTradeIntent(
    listingId: string,
    buyer: InvestorProfile,
    settlementMode: 'OFF_CHAIN' | 'ON_CHAIN' = 'ON_CHAIN',
  ) {
    if (!this.tradeLockService.lock(listingId)) {
      throw new BadRequestException('Transaction in progress...');
    }

    try {
      const result = await this.tradeRepo.manager.transaction(
        async (manager: EntityManager) => {
          const listing = await manager
            .getRepository(SecondaryMarketListing)
            .createQueryBuilder('listing')
            .setLock('pessimistic_write')
            .where('listing.id = :listingId', { listingId })
            .getOne();

          if (!listing || listing.status !== ListingStatus.ACTIVE) {
            throw new BadRequestException('Listing is no longer active.');
          }

          const sellerProfile = await this.ownershipService.getInvestorByUserId(
            listing.sellerId,
          );

          const totalPrice =
            Number(listing.unitsForSale) * Number(listing.pricePerUnit);

          const databaseWallet = buyer.user?.walletAddress;
          if (!databaseWallet || !ethers.isAddress(databaseWallet)) {
            throw new BadRequestException('Buyer wallet is not configured.');
          }

          const trade = manager.create(Trade, {
            buyer,
            seller: sellerProfile,
            listingId: listing.id,
            asset: { id: listing.assetId } as Asset,
            units: Number(listing.unitsForSale),
            pricePerUnit: listing.pricePerUnit,
            totalPrice,
            status: TradeStatus.PENDING,
            settlementMode:
              settlementMode === 'ON_CHAIN'
                ? SettlementMode.ON_CHAIN
                : SettlementMode.OFF_CHAIN,
            executedAt: new Date(),
          });

          const savedTrade = await manager.save(Trade, trade);

          listing.status = ListingStatus.PENDING;
          await manager.save(SecondaryMarketListing, listing);

          return {
            success: true,
            tradeId: savedTrade.id,
            status: TradeStatus.PENDING,
            settlementMode: savedTrade.settlementMode,
            listingId: listing.id,
            totalPrice,
            sellerUserId: sellerProfile.user?.id,
          };
        },
      );

      // 🛡️ NOTIFICATION: Inform buyer and seller trade intent created
      try {
        await this.notificationOrchestrator.buildAndSave(
          buyer.user.id,
          'trade.intent_created',
          {
            title: 'Trade Intent Created',
            message: `Your trade intent for listing ${listingId} has been initialized.`,
            tradeId: result.tradeId,
            timestamp: new Date(),
          },
        );

        if (result.sellerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            result.sellerUserId,
            'trade.intent_created',
            {
              title: 'Listing Pending Sale',
              message: `A buyer has initiated a trade intent for your listing.`,
              tradeId: result.tradeId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err) {
        this.logger.error(`Failed to send trade intent notification: ${err}`);
      }

      return result;
    } finally {
      this.tradeLockService.unlock(listingId);
    }
  }

  // =========================================================
  // 2. SUBMIT ON-CHAIN TRANSACTION HASH
  // =========================================================
  async submitOnChainTransaction(
    userId: string,
    tradeId: string,
    txHash: string,
  ) {
    if (!txHash || !ethers.isHexString(txHash, 32)) {
      throw new BadRequestException('Invalid transaction hash.');
    }

    const normalizedHash = txHash.toLowerCase();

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

  // =========================================================
  // 3. VERIFY ON-CHAIN TRANSACTION & FINALIZE OWNERSHIP
  // =========================================================
  async verifyOnChainTrade(tradeId: string, txHash: string) {
    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: ['buyer', 'buyer.user', 'seller', 'seller.user', 'asset'],
    });

    if (!trade) {
      throw new NotFoundException('Trade record not found.');
    }

    if (trade.status === TradeStatus.COMPLETED) {
      return {
        success: true,
        tradeId,
        status: TradeStatus.COMPLETED,
        txHash: trade.txHash,
      };
    }

    const provider = this.blockchainService.getProvider();
    const receipt = await provider.getTransactionReceipt(txHash);

    if (!receipt) {
      throw new BadRequestException('Transaction not mined yet.');
    }

    if (receipt.status !== 1) {
      throw new BadRequestException('On-chain trade transaction reverted.');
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
          };
        }

        await this.ownershipService.removeUnits(
          trade.seller.id,
          trade.asset.id,
          trade.units,
          manager,
        );

        await this.ownershipService.addUnits(
          trade.buyer,
          trade.asset.id,
          trade.units,
          manager,
        );

        lockedTrade.status = TradeStatus.COMPLETED;
        lockedTrade.txHash = txHash.toLowerCase();
        lockedTrade.settlementMode = SettlementMode.ON_CHAIN;
        const savedTrade = await manager.save(Trade, lockedTrade);

        await manager.update(
          SecondaryMarketListing,
          { id: trade.listingId },
          { status: ListingStatus.SOLD },
        );

        await this.auditService.log(
          {
            adminId: trade.buyer.user.id,
            targetId: savedTrade.id,
            action: AdminAction.TRADE_COMPLETED,
            reason: `On-chain atomic trade intent verified successfully (TX: ${txHash})`,
          },
          manager,
        );

        return {
          success: true,
          tradeId,
          status: TradeStatus.COMPLETED,
          txHash,
        };
      },
    );

    // 🛡️ NOTIFICATION: Inform buyer and seller trade completed successfully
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
            timestamp: new Date(),
          },
        );
      }
    } catch (err) {
      this.logger.error(`Failed to send trade completion notification: ${err}`);
    }

    return result;
  }

  // =========================================================
  // 4. LIVE STATUS POLLING
  // =========================================================
  async getLiveStatus(tradeId: string, userId: string) {
    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: ['buyer', 'buyer.user', 'seller', 'seller.user', 'asset'],
    });

    if (!trade) {
      throw new NotFoundException('Trade record not found.');
    }

    if (trade.buyer?.user?.id !== userId && trade.seller?.user?.id !== userId) {
      throw new ForbiddenException('Unauthorized to view this trade status.');
    }

    return trade;
  }

  // =========================================================
  // 5. LEGACY/FALLBACK EXECUTE & INDEXER SYNC METHODS
  // =========================================================
  async executeTrade(
    listingId: string,
    buyer: InvestorProfile,
    settlementMode: 'OFF_CHAIN' | 'ON_CHAIN' = 'OFF_CHAIN',
  ): Promise<Trade> {
    if (!this.tradeLockService.lock(listingId)) {
      throw new BadRequestException('Transaction in progress...');
    }
    try {
      return await this.tradeRepo.manager.transaction(
        async (manager: EntityManager) => {
          const listing = await manager
            .getRepository(SecondaryMarketListing)
            .createQueryBuilder('listing')
            .setLock('pessimistic_write')
            .where('listing.id = :listingId', { listingId })
            .getOne();

          if (!listing || listing.status !== ListingStatus.ACTIVE) {
            throw new BadRequestException('Listing is no longer active');
          }

          const asset = await manager.findOne(Asset, {
            where: { id: listing.assetId },
          });

          if (!asset || !asset.tokenAddress) {
            throw new BadRequestException(
              'Asset or token address not found for oracle price validation.',
            );
          }

          // 🛡️ EXACT MIRROR OF SOLIDITY _checkPriceBand LOGIC FOR OFF-CHAIN TRADES
          const units = Number(listing.unitsForSale);
          const pricePerUnit = Number(listing.pricePerUnit);
          const totalPrice = units * pricePerUnit;

          if (units <= 0) {
            throw new BadRequestException('Invalid purchase amount');
          }

          try {
            // totalTradePrice is in 6 decimals (USDC). Multiplying by 1000000000000n scales it to 18 decimals,
            // matching the 18-decimal scale set by OracleService and the contract.
            const totalTradePriceBigInt = ethers.parseUnits(
              totalPrice.toString(),
              6,
            );
            const pricePerToken =
              (totalTradePriceBigInt * 1000000000000n) / BigInt(units);

            const { min: minPerToken, max: maxPerToken } =
              await this.blockchainService.getPriceBand(asset.tokenAddress);

            const buffer = minPerToken / 100n; // 1% buffer matching solidity
            const effectiveMin =
              minPerToken > buffer ? minPerToken - buffer : 0n;
            const effectiveMax = maxPerToken + buffer;

            if (pricePerToken < effectiveMin || pricePerToken > effectiveMax) {
              throw new BadRequestException(
                'Off-chain trade rejected: Price outside permitted oracle band.',
              );
            }
          } catch (oracleErr: any) {
            if (oracleErr instanceof BadRequestException) throw oracleErr;
            this.logger.error(
              `Oracle price band check failed: ${oracleErr.message}`,
            );
            throw new BadRequestException(
              'Failed to verify trade price against on-chain oracle bands.',
            );
          }

          const sellerProfile = await this.ownershipService.getInvestorByUserId(
            listing.sellerId,
          );

          if (settlementMode === 'ON_CHAIN') {
            const stablecoinAddress = this.configService.get<string>(
              'NEXT_PUBLIC_STABLECOIN_ADDRESS',
            )!;
            const marketplaceAddress =
              this.blockchainService.getMarketplaceAddress();

            const buyerAllowance = await this.blockchainService.getAllowance(
              stablecoinAddress,
              buyer.user.walletAddress!,
              marketplaceAddress,
            );

            if (buyerAllowance < BigInt(totalPrice)) {
              throw new BadRequestException(
                'Insufficient MockUSDC allowance. Please approve the marketplace first.',
              );
            }

            const trade = manager.create(Trade, {
              buyer,
              seller: sellerProfile,
              listingId: listing.id,
              asset: { id: listing.assetId } as any,
              units: Number(listing.unitsForSale),
              pricePerUnit: listing.pricePerUnit,
              totalPrice,
              status: TradeStatus.LOCKED,
              settlementMode: SettlementMode.ON_CHAIN,
              executedAt: new Date(),
            });

            const savedTrade = await manager.save(trade);

            listing.status = ListingStatus.PENDING;
            await manager.save(listing);

            await this.auditService.log(
              {
                adminId: buyer.user.id,
                targetId: savedTrade.id,
                action: AdminAction.TRADE_COMPLETED,
                reason: `On-chain intent trade initialized, awaiting transaction submission.`,
              },
              manager,
            );

            return savedTrade;
          } else {
            const buyerBalance = await this.walletService.getBalance(
              buyer.user.id,
            );

            if (Number(buyerBalance) < totalPrice) {
              throw new BadRequestException('Insufficient balance.');
            }

            const trade = manager.create(Trade, {
              buyer,
              seller: sellerProfile,
              listingId: listing.id,
              asset: { id: listing.assetId } as any,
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
            await manager.save(listing);
            return savedTrade;
          }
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
    const savedTrade = await this.tradeRepo.manager.transaction(
      async (manager: EntityManager) => {
        let trade = await manager.findOne(Trade, {
          where: { listingId, status: TradeStatus.PENDING },
          relations: ['seller', 'buyer', 'asset', 'seller.user', 'buyer.user'],
          lock: { mode: 'pessimistic_write' },
        });

        const listing = await manager
          .getRepository(SecondaryMarketListing)
          .createQueryBuilder('listing')
          .setLock('pessimistic_write')
          .where('listing.id = :listingId', { listingId })
          .getOne();

        if (!listing) {
          throw new NotFoundException('Listing not found');
        }

        const totalPrice =
          Number(listing.unitsForSale) * Number(listing.pricePerUnit);
        const sellerProfile = await this.ownershipService.getInvestorByUserId(
          listing.sellerId,
        );

        if (!trade) {
          trade = manager.create(Trade, {
            buyer,
            seller: sellerProfile,
            listingId: listing.id,
            asset: { id: listing.assetId } as any,
            units: Number(listing.unitsForSale),
            pricePerUnit: listing.pricePerUnit,
            totalPrice,
            status: TradeStatus.PENDING,
            settlementMode: SettlementMode.ON_CHAIN,
            executedAt: new Date(),
          });
          trade = await manager.save(Trade, trade);
        }

        trade.status = TradeStatus.COMPLETED;
        trade.txHash = txHash;
        trade.settlementMode = SettlementMode.ON_CHAIN;
        const saved = await manager.save(Trade, trade);

        await this.ownershipService.removeUnits(
          sellerProfile.id,
          listing.assetId,
          Number(listing.unitsForSale),
          manager,
        );

        await this.ownershipService.addUnits(
          buyer,
          listing.assetId,
          Number(listing.unitsForSale),
          manager,
        );

        listing.status = ListingStatus.SOLD;
        await manager.save(SecondaryMarketListing, listing);

        await this.auditService.log(
          {
            adminId: buyer.user.id,
            targetId: saved.id,
            action: AdminAction.TRADE_COMPLETED,
            reason: `On-chain atomic trade synced successfully via indexer (TX: ${txHash})`,
          },
          manager,
        );

        return saved;
      },
    );

    // 🛡️ NOTIFICATION: Inform participants of sync completion
    try {
      if (buyer?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          buyer.user.id,
          'trade.completed',
          {
            title: 'Trade Synced & Completed',
            message: `Your on-chain trade has been successfully synced and completed.`,
            tradeId: savedTrade.id,
            timestamp: new Date(),
          },
        );
      }
    } catch (err) {
      this.logger.error(`Failed to send sync trade notification: ${err}`);
    }

    return savedTrade;
  }

  async settleTrade(tradeId: string, currentUserId: string): Promise<Trade> {
    const tradeResult = await this.settlementMutex.runExclusive(async () => {
      const trade = await this.tradeRepo.findOne({
        where: { id: tradeId },
        relations: ['seller', 'seller.user', 'buyer', 'buyer.user', 'asset'],
      });

      if (!trade || trade.buyer.user.id !== currentUserId)
        throw new BadRequestException('Unauthorized or trade not found');
      if (
        trade.status !== TradeStatus.LOCKED &&
        trade.status !== TradeStatus.PENDING
      )
        throw new BadRequestException(
          `Cannot settle trade in ${trade.status} status`,
        );

      const receipt = await this.blockchainService.settleTrade(
        trade.listingId,
        trade.seller.user.walletAddress!,
        trade.buyer.user.walletAddress!,
        trade.units.toString(),
      );

      return await this.tradeRepo.manager.transaction(async (manager) => {
        const txTrade = await manager.findOne(Trade, {
          where: { id: tradeId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!txTrade) throw new Error('Trade not found.');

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
        );
        await this.ownershipService.addUnits(
          trade.buyer,
          trade.asset.id,
          trade.units,
          manager,
        );

        txTrade.status = TradeStatus.COMPLETED;
        txTrade.txHash = receipt.hash;
        txTrade.settlementMode = SettlementMode.OFF_CHAIN;
        await manager.save(Trade, txTrade);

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
            reason: `Off-chain trade escrow settlement finalized on-chain (TX: ${receipt.hash}).`,
          },
          manager,
        );

        return txTrade;
      });
    });

    // 🛡️ NOTIFICATION: Inform buyer and seller escrow settlement completed
    try {
      if (tradeResult.buyer?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          tradeResult.buyer.user.id,
          'trade.completed',
          {
            title: 'Escrow Settlement Completed',
            message: `Your trade for "${tradeResult.asset?.title || 'Asset'}" has been settled.`,
            tradeId,
            timestamp: new Date(),
          },
        );
      }
      if (tradeResult.seller?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          tradeResult.seller.user.id,
          'trade.completed',
          {
            title: 'Escrow Released & Paid',
            message: `Funds for your sold asset units have been released to your account.`,
            tradeId,
            timestamp: new Date(),
          },
        );
      }
    } catch (err) {
      this.logger.error(
        `Failed to send escrow settlement notification: ${err}`,
      );
    }

    return tradeResult;
  }

  async getTrades() {
    return this.tradeRepo.find({
      relations: ['seller', 'buyer', 'asset'],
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
      ],
      relations: [
        'seller',
        'buyer',
        'asset',
        'seller.user',
        'buyer.user',
        'listing',
      ],
      order: { executedAt: 'DESC' },
    });
  }

  async getTradeForDispute(tradeId: string): Promise<Trade> {
    const trade = await this.tradeRepo.findOne({
      where: { id: tradeId },
      relations: ['buyer', 'seller', 'buyer.user', 'seller.user'],
    });
    if (!trade) throw new BadRequestException('Trade record not found');
    if (
      trade.status !== TradeStatus.LOCKED &&
      trade.status !== TradeStatus.PENDING
    )
      throw new BadRequestException(
        'Only LOCKED or PENDING trades can be disputed.',
      );
    return trade;
  }

  // =========================================================
  // CANCEL TRADE INTENT & RESTORE LISTING TO ACTIVE
  // =========================================================
  async cancelTradeIntent(tradeId: string, userId: string) {
    return await this.tradeRepo.manager.transaction(
      async (manager: EntityManager) => {
        // 1. Fetch and lock ONLY the Trade entity directly without nullable relations
        const trade = await manager.findOne(Trade, {
          where: { id: tradeId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!trade) {
          throw new NotFoundException('Trade intent not found.');
        }

        // 2. Fetch required relations separately if needed for validation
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

        // 3. Update trade status
        trade.status = TradeStatus.CANCELLED;
        await manager.save(Trade, trade);

        // 4. Restore the associated listing status back to ACTIVE
        if (trade.listingId) {
          const listing = await manager.findOne(SecondaryMarketListing, {
            where: { id: trade.listingId },
            lock: { mode: 'pessimistic_write' },
          });

          if (listing && listing.status === ListingStatus.PENDING) {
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
