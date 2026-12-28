import { Injectable, Logger, ConflictException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ethers } from 'ethers';
import { SecondaryMarketListing } from '../../../secondary-market/listing/listing.entity';
import { ListingStatus } from '../../../secondary-market/listing/enums/listing-status.enum';
import { Trade } from '../../../secondary-market/trade/trade.entity';
import { TradeStatus } from '../../../secondary-market/trade/enums/trade-status.enum';
import { TradeService } from '../../../secondary-market/trade/trade.service';
import { InvestorProfile } from '../../../investor/investor.entity';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BYTES32_REGEX = /^0x[0-9a-f]{64}$/i;

@Injectable()
export class MarketplaceHandler {
  private readonly logger = new Logger(MarketplaceHandler.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly tradeService: TradeService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private normalizeTxHash(txHash: string): string {
    return String(txHash || '')
      .trim()
      .toLowerCase();
  }

  private formatChainValue(value: bigint | string): string {
    try {
      return BigInt(value).toString();
    } catch {
      return String(value);
    }
  }

  private async findListingByIdOrTopicHash(
    manager: EntityManager,
    listingIdOrHash: string,
    txHash?: string,
  ): Promise<SecondaryMarketListing | null> {
    const clean = String(listingIdOrHash || '').trim();
    const listingRepo = manager.getRepository(SecondaryMarketListing);

    if (clean && UUID_REGEX.test(clean)) {
      return listingRepo
        .createQueryBuilder('listing')
        .setLock('pessimistic_write')
        .where('listing.id = :id', { id: clean })
        .getOne();
    }

    if (txHash && ethers.isHexString(txHash, 32)) {
      const tradeByHash = await manager.getRepository(Trade).findOne({
        where: { txHash: txHash.toLowerCase() },
      });
      if (tradeByHash?.listingId && UUID_REGEX.test(tradeByHash.listingId)) {
        const byTrade = await listingRepo
          .createQueryBuilder('listing')
          .setLock('pessimistic_write')
          .where('listing.id = :id', { id: tradeByHash.listingId })
          .getOne();
        if (byTrade) return byTrade;
      }
    }

    if (clean && BYTES32_REGEX.test(clean)) {
      const normalizedHash = clean.toLowerCase();
      const candidates = await listingRepo
        .createQueryBuilder('listing')
        .setLock('pessimistic_write')
        .where('listing.status IN (:...statuses)', {
          statuses: [
            ListingStatus.ACTIVE,
            ListingStatus.PENDING,
            ListingStatus.CANCELLED,
            ListingStatus.SOLD,
          ],
        })
        .getMany();

      return (
        candidates.find(
          (row) => ethers.id(row.id).toLowerCase() === normalizedHash,
        ) ?? null
      );
    }

    return null;
  }

  private async resolveBuyerByAddressOrId(
    buyerIdentifier: string,
  ): Promise<InvestorProfile> {
    const clean = String(buyerIdentifier || '').trim();
    const investorRepo = this.dataSource.getRepository(InvestorProfile);

    const byWallet = await investorRepo
      .createQueryBuilder('investor')
      .innerJoinAndSelect('investor.user', 'user')
      .where('LOWER(user.walletAddress) = LOWER(:wallet)', { wallet: clean })
      .getOne();

    if (byWallet) {
      return byWallet;
    }

    if (UUID_REGEX.test(clean)) {
      const byUserId = await investorRepo
        .createQueryBuilder('investor')
        .innerJoinAndSelect('investor.user', 'user')
        .where('user.id = :userId', { userId: clean })
        .getOne();

      if (byUserId) {
        return byUserId;
      }
    }

    throw new Error(
      `Buyer investor profile not found for wallet or user ID: ${buyerIdentifier}`,
    );
  }

  private async resolveEffectiveListingId(
    listingId: string,
    normalizedTxHash: string,
  ): Promise<string> {
    const clean = String(listingId || '').trim();
    if (UUID_REGEX.test(clean)) return clean;

    if (normalizedTxHash && ethers.isHexString(normalizedTxHash, 32)) {
      const existingTrade = await this.dataSource.getRepository(Trade).findOne({
        where: { txHash: normalizedTxHash },
      });
      if (
        existingTrade?.listingId &&
        UUID_REGEX.test(existingTrade.listingId)
      ) {
        return existingTrade.listingId;
      }
    }

    const resolvedListing = await this.dataSource.transaction(async (manager) =>
      this.findListingByIdOrTopicHash(manager, clean, normalizedTxHash),
    );
    if (resolvedListing?.id) {
      return resolvedListing.id;
    }

    return clean;
  }

  async handleListingCreated(
    listingId: string,
    seller: string,
    token: string,
    amount: bigint | string,
    txHash: string,
  ) {
    const normalizedTxHash = this.normalizeTxHash(txHash);
    this.logger.log(
      `[Index] ListingCreated: ID=${listingId}, Seller=${seller}, Token=${token}, Amount=${this.formatChainValue(amount)}, Tx: ${normalizedTxHash}`,
    );

    await this.dataSource.transaction(async (manager) => {
      const listing = await this.findListingByIdOrTopicHash(
        manager,
        listingId,
        normalizedTxHash,
      );

      if (!listing) {
        this.logger.warn(
          `Listing ${listingId} detected on-chain but not found in off-chain database.`,
        );
        return;
      }

      if (
        listing.status === ListingStatus.SOLD ||
        listing.status === ListingStatus.CANCELLED ||
        listing.blockchainStatus === 'CANCELLED'
      ) {
        this.logger.warn(
          `Listing ${listing.id} is ${listing.status} (${listing.blockchainStatus}); skipping ListingCreated overwrite.`,
        );
        return;
      }

      if (
        listing.txHash &&
        listing.txHash.toLowerCase() !== normalizedTxHash &&
        listing.blockchainStatus === 'CONFIRMED'
      ) {
        this.logger.warn(
          `Listing ${listing.id} already confirmed with tx ${listing.txHash}; skipping conflicting tx ${normalizedTxHash}.`,
        );
        return;
      }

      listing.status = ListingStatus.ACTIVE;
      listing.blockchainStatus = 'CONFIRMED';
      listing.txHash = normalizedTxHash;

      await manager.getRepository(SecondaryMarketListing).save(listing);
      this.logger.log(
        `Listing ${listing.id} successfully confirmed and active via indexer.`,
      );
    });
  }

  async handleListingCancelled(listingId: string, txHash: string) {
    const normalizedTxHash = this.normalizeTxHash(txHash);
    this.logger.log(
      `[Index] ListingCancelled: ID=${listingId}, Tx: ${normalizedTxHash}`,
    );

    await this.dataSource.transaction(async (manager) => {
      const listingRepo = manager.getRepository(SecondaryMarketListing);
      const listing = await this.findListingByIdOrTopicHash(
        manager,
        listingId,
        normalizedTxHash,
      );

      if (!listing) {
        this.logger.warn(
          `Listing ${listingId} not found in DB during indexer cancellation event.`,
        );
        return;
      }

      if (listing.status === ListingStatus.SOLD) {
        this.logger.warn(
          `Listing ${listing.id} is already SOLD; ignoring cancellation event.`,
        );
        return;
      }

      if (
        listing.status === ListingStatus.CANCELLED &&
        listing.blockchainStatus === 'CANCELLED'
      ) {
        this.logger.log(
          `Listing ${listing.id} is already CANCELLED; ignoring duplicate event.`,
        );
        return;
      }

      await listingRepo.update(
        { id: listing.id },
        {
          status: ListingStatus.CANCELLED,
          blockchainStatus: 'CANCELLED',
        },
      );
      this.logger.log(
        `Listing ${listing.id} marked CANCELLED via indexer cancellation event (cancelTx=${normalizedTxHash || 'n/a'}).`,
      );
    });
  }

  private async syncTradeExecutedIdempotently(
    eventLabel: 'TradeExecuted' | 'OnChainTradeExecuted',
    listingId: string,
    buyer: string,
    txHash: string,
  ): Promise<void> {
    const normalizedTxHash = this.normalizeTxHash(txHash);
    const buyerProfile = await this.resolveBuyerByAddressOrId(buyer);
    const effectiveListingId = await this.resolveEffectiveListingId(
      listingId,
      normalizedTxHash,
    );

    if (normalizedTxHash && ethers.isHexString(normalizedTxHash, 32)) {
      const existingByHash = await this.dataSource
        .getRepository(Trade)
        .findOne({
          where: { txHash: normalizedTxHash },
          relations: ['buyer'],
        });

      if (existingByHash && existingByHash.status === TradeStatus.COMPLETED) {
        const sameBuyer = existingByHash.buyerId === buyerProfile.id;
        const sameListing =
          !UUID_REGEX.test(effectiveListingId) ||
          existingByHash.listingId === effectiveListingId;

        if (sameBuyer && sameListing) {
          this.logger.log(
            `[${eventLabel}] Idempotent replay: tx ${normalizedTxHash} already COMPLETED for trade ${existingByHash.id}.`,
          );
          return;
        }

        const conflictMsg = `Tx ${normalizedTxHash} is already COMPLETED for trade ${existingByHash.id} (buyer=${existingByHash.buyerId}, listing=${existingByHash.listingId}); refusing conflicting sync for buyer=${buyerProfile.id}, listing=${effectiveListingId}.`;
        this.logger.error(conflictMsg);
        throw new ConflictException(conflictMsg);
      }
    }

    await this.tradeService.syncOnChainTrade(
      effectiveListingId,
      buyerProfile,
      normalizedTxHash,
    );
  }

  async handleTradeExecuted(
    listingId: string,
    seller: string,
    buyer: string,
    price: bigint | string,
    txHash: string,
  ) {
    const normalizedTxHash = this.normalizeTxHash(txHash);
    this.logger.log(
      `[Index] TradeExecuted: ID=${listingId}, Seller=${seller}, Buyer=${buyer}, Price=${this.formatChainValue(price)}, Tx: ${normalizedTxHash}`,
    );

    try {
      await this.syncTradeExecutedIdempotently(
        'TradeExecuted',
        listingId,
        buyer,
        normalizedTxHash,
      );
      this.logger.log(
        `Off-chain escrow/trade settled & synchronized via indexer for listing ${listingId}`,
      );
    } catch (error: unknown) {
      this.logger.error(
        `Failed to sync TradeExecuted for listing ${listingId}: ${this.formatError(error)}`,
      );
      throw error;
    }
  }

  async handleOnChainTradeExecuted(
    listingId: string,
    buyer: string,
    unitsBought: bigint | string,
    totalCost: bigint | string,
    txHash: string,
  ) {
    const normalizedTxHash = this.normalizeTxHash(txHash);
    this.logger.log(
      `[Index] OnChainTradeExecuted: ID=${listingId}, Buyer=${buyer}, Units=${this.formatChainValue(unitsBought)}, Cost=${this.formatChainValue(totalCost)}, Tx: ${normalizedTxHash}`,
    );

    try {
      await this.syncTradeExecutedIdempotently(
        'OnChainTradeExecuted',
        listingId,
        buyer,
        normalizedTxHash,
      );
      this.logger.log(
        `On-chain trade fulfillment successfully synchronized via indexer for listing ${listingId}`,
      );
    } catch (error: unknown) {
      this.logger.error(
        `Failed to sync OnChainTradeExecuted for listing ${listingId}: ${this.formatError(error)}`,
      );
      throw error;
    }
  }
}
