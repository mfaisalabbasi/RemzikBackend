import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, FindOptionsWhere } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Mutex } from 'async-mutex';
import * as crypto from 'crypto';
import { ethers } from 'ethers';
import { SecondaryMarketListing } from './listing.entity';
import { CreateListingDto } from './dto/create-listing.dto';
import { OwnershipService } from '../../ownership/ownership.service';
import { ListingStatus } from './enums/listing-status.enum';
import { AuditService } from 'src/audit/audit.service';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { User } from 'src/user/user.entity';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

@Injectable()
export class ListingService {
  private readonly logger = new Logger(ListingService.name);
  private readonly listingMutex = new Mutex();

  constructor(
    @InjectRepository(SecondaryMarketListing)
    private readonly listingRepo: Repository<SecondaryMarketListing>,
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(InvestmentProduct)
    private readonly productRepo: Repository<InvestmentProduct>,
    private readonly ownershipService: OwnershipService,
    private readonly auditService: AuditService,
    private readonly blockchainService: BlockchainService,
    private readonly configService: ConfigService,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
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

  private async assertSellerWhitelisted(userId: string): Promise<void> {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User account not found.');
    }

    const walletAddress = String(user.walletAddress || '').trim();
    if (!walletAddress || !ethers.isAddress(walletAddress)) {
      throw new BadRequestException(
        'A valid verified wallet address is required before listing on the secondary market.',
      );
    }

    const isWhitelisted =
      await this.blockchainService.isVerified(walletAddress);
    if (!isWhitelisted) {
      throw new ForbiddenException(
        'Wallet is not whitelisted on the identity registry to list or trade on the secondary market.',
      );
    }
  }

  private async resolveTrancheContext(
    assetId: string,
    productId?: string | null,
  ): Promise<{ productId: string | null; tokenAddress: string | null }> {
    if (productId) {
      const product = await this.productRepo.findOne({
        where: { id: productId, asset: { id: assetId } },
      });
      if (!product) {
        throw new BadRequestException(
          'Selected investment product tranche does not belong to this asset.',
        );
      }
      return {
        productId: product.id,
        tokenAddress: product.tokenAddress || null,
      };
    }

    const linkedProducts = await this.productRepo.find({
      where: { asset: { id: assetId } },
      order: { createdAt: 'ASC' },
    });

    if (linkedProducts.length > 0) {
      const tokenizedProduct =
        linkedProducts.find((p) => Boolean(p.tokenAddress)) ||
        linkedProducts[0];
      return {
        productId: tokenizedProduct.id,
        tokenAddress: tokenizedProduct.tokenAddress || null,
      };
    }

    return { productId: null, tokenAddress: null };
  }

  private async getOwnedUnitsForScope(
    userId: string,
    assetId: string,
    productId: string | null,
  ): Promise<number> {
    if (productId) {
      return Number(
        await this.ownershipService.getUserUnitsForProduct(
          userId,
          assetId,
          productId,
        ),
      );
    }

    return Number(
      await this.ownershipService.getUserUnitsForAsset(userId, assetId),
    );
  }

  async getReservedUnits(
    userId: string,
    assetId: string,
    productId?: string | null,
  ): Promise<number> {
    const statuses = [ListingStatus.ACTIVE, ListingStatus.PENDING];
    const where: FindOptionsWhere<SecondaryMarketListing>[] = productId
      ? statuses.map((status) => ({
          sellerId: userId,
          assetId,
          productId,
          status,
        }))
      : statuses.map((status) => ({
          sellerId: userId,
          assetId,
          status,
        }));

    const reservedListings = await this.listingRepo.find({ where });
    return reservedListings.reduce(
      (sum, l) => sum + Number(l.unitsForSale || 0),
      0,
    );
  }

  async createListing(
    sellerId: string,
    dto: CreateListingDto,
    txHash: string,
    listingId: string,
  ): Promise<SecondaryMarketListing> {
    await this.assertSellerWhitelisted(sellerId);
    const normalizedTxHash = txHash.trim().toLowerCase();

    return this.listingMutex.runExclusive(async () => {
      const existingByHash = await this.listingRepo.findOne({
        where: { txHash: normalizedTxHash },
      });
      if (existingByHash && existingByHash.id !== listingId) {
        throw new ConflictException(
          'Transaction hash is already associated with another listing.',
        );
      }

      const isActive = await this.blockchainService.isListingActive(listingId);
      if (!isActive) {
        throw new BadRequestException(
          'Listing not found or not active on-chain.',
        );
      }

      const asset = await this.assetRepo.findOne({
        where: { id: dto.assetId },
      });
      if (!asset) throw new NotFoundException('Asset not found.');

      const { productId, tokenAddress } = await this.resolveTrancheContext(
        dto.assetId,
        dto.productId,
      );

      let wasAlreadyConfirmed = false;

      const savedListing = await this.listingRepo.manager.transaction(
        async (manager: EntityManager) => {
          const existing = await manager.findOne(SecondaryMarketListing, {
            where: { id: listingId },
            lock: { mode: 'pessimistic_write' },
          });

          if (existing) {
            if (existing.sellerId !== sellerId) {
              throw new ConflictException(
                'Listing ID belongs to another seller.',
              );
            }
            if (
              existing.status === ListingStatus.ACTIVE &&
              existing.blockchainStatus === 'CONFIRMED' &&
              existing.txHash?.toLowerCase() === normalizedTxHash
            ) {
              wasAlreadyConfirmed = true;
              return existing;
            }
            if (existing.status === ListingStatus.SOLD) {
              throw new ConflictException('Listing has already been sold.');
            }
            if (
              existing.status === ListingStatus.CANCELLED ||
              existing.blockchainStatus === 'CANCELLED'
            ) {
              throw new ConflictException(
                'Listing has been cancelled and cannot be reactivated.',
              );
            }
            existing.productId = existing.productId || productId;
            existing.tokenAddress = existing.tokenAddress || tokenAddress;
            existing.status = ListingStatus.ACTIVE;
            existing.blockchainStatus = 'CONFIRMED';
            existing.txHash = normalizedTxHash;
            return manager.save(SecondaryMarketListing, existing);
          }

          const listing = manager.create(SecondaryMarketListing, {
            id: listingId,
            sellerId,
            assetId: dto.assetId,
            productId,
            tokenAddress,
            unitsForSale: dto.unitsForSale,
            pricePerUnit: dto.pricePerUnit,
            expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
            status: ListingStatus.ACTIVE,
            blockchainStatus: 'CONFIRMED',
            txHash: normalizedTxHash,
          });

          const saved = await manager.save(SecondaryMarketListing, listing);

          await this.auditService.log(
            {
              adminId: sellerId,
              targetId: saved.id,
              action: AdminAction.LISTING_CREATED,
              reason: `Listing confirmed on-chain${productId ? ` (tranche ${productId})` : ''}. TX: ${normalizedTxHash}`,
            },
            manager,
          );
          return saved;
        },
      );

      if (!wasAlreadyConfirmed) {
        try {
          await this.notificationOrchestrator.buildAndSave(
            sellerId,
            'listing.created',
            {
              title: 'Secondary Market Listing Active',
              message: `Your listing for ${dto.unitsForSale} units of "${asset.title}" is now active on the marketplace.`,
              listingId: savedListing.id,
              productId: savedListing.productId,
              timestamp: new Date(),
            },
          );
        } catch (err: unknown) {
          this.logger.error(
            `Failed to send listing creation notification: ${this.formatError(err)}`,
          );
        }
      }

      return savedListing;
    });
  }

  async prepareListing(
    sellerId: string,
    dto: CreateListingDto,
  ): Promise<{
    listingId: string;
    productId: string | null;
    tokenAddress: string | null;
    idempotentReplay?: boolean;
  }> {
    await this.assertSellerWhitelisted(sellerId);
    const idempotencyKey = dto.idempotencyKey?.trim()
      ? dto.idempotencyKey.trim().slice(0, 128)
      : null;

    return this.listingMutex.runExclusive(async () => {
      const { productId, tokenAddress } = await this.resolveTrancheContext(
        dto.assetId,
        dto.productId,
      );

      const listingPrice = Number(dto.pricePerUnit);
      if (!Number.isFinite(listingPrice) || listingPrice <= 0) {
        throw new BadRequestException(
          'Listing price per unit must be greater than zero.',
        );
      }

      const tranche = productId
        ? await this.productRepo.findOne({ where: { id: productId } })
        : null;
      const referenceUnitPrice = Number(tranche?.unitPrice ?? 0);
      if (referenceUnitPrice > 0) {
        const ratio = listingPrice / referenceUnitPrice;
        if (ratio < 0.25 || ratio > 4) {
          this.logger.warn(
            `Listing price outlier | listing=${listingPrice} trancheUnitPrice=${referenceUnitPrice} productId=${productId}`,
          );
        }
      }

      try {
        return await this.listingRepo.manager.transaction(async (manager) => {
          if (idempotencyKey) {
            const existingByKey = await manager.findOne(
              SecondaryMarketListing,
              {
                where: { sellerId, idempotencyKey },
                lock: { mode: 'pessimistic_write' },
              },
            );
            if (existingByKey) {
              return {
                listingId: existingByKey.id,
                productId: existingByKey.productId,
                tokenAddress: existingByKey.tokenAddress,
                idempotentReplay: true,
              };
            }
          }

          const staleQuery = manager
            .createQueryBuilder()
            .delete()
            .from(SecondaryMarketListing)
            .where(
              'sellerId = :sellerId AND assetId = :assetId AND status = :status AND createdAt < :threshold',
              {
                sellerId,
                assetId: dto.assetId,
                status: ListingStatus.PENDING,
                threshold: new Date(Date.now() - 10 * 60 * 1000),
              },
            )
            .andWhere('id NOT IN (SELECT "listingId" FROM "trades")');

          if (productId) {
            staleQuery.andWhere('"productId" = :productId', { productId });
          }
          await staleQuery.execute();

          const ownedUnits = await this.getOwnedUnitsForScope(
            sellerId,
            dto.assetId,
            productId,
          );

          const whereClause: FindOptionsWhere<SecondaryMarketListing>[] =
            productId
              ? [
                  {
                    sellerId,
                    assetId: dto.assetId,
                    productId,
                    status: ListingStatus.ACTIVE,
                  },
                  {
                    sellerId,
                    assetId: dto.assetId,
                    productId,
                    status: ListingStatus.PENDING,
                  },
                ]
              : [
                  {
                    sellerId,
                    assetId: dto.assetId,
                    status: ListingStatus.ACTIVE,
                  },
                  {
                    sellerId,
                    assetId: dto.assetId,
                    status: ListingStatus.PENDING,
                  },
                ];

          const existingListings = await manager.find(SecondaryMarketListing, {
            where: whereClause,
            lock: { mode: 'pessimistic_write' },
          });

          const reservedUnits = existingListings.reduce(
            (sum, l) => sum + Number(l.unitsForSale),
            0,
          );

          const availableUnits = Number(ownedUnits) - reservedUnits;

          if (Number(dto.unitsForSale) <= 0) {
            throw new BadRequestException(
              'Units for sale must be greater than zero.',
            );
          }

          if (Number(dto.unitsForSale) > availableUnits) {
            const scopeLabel = productId
              ? `tranche ${productId}`
              : `asset ${dto.assetId}`;
            throw new BadRequestException(
              `Insufficient available units for ${scopeLabel}. You own ${ownedUnits}, but have ${reservedUnits} units already listed or pending.`,
            );
          }

          const listingId = crypto.randomUUID();
          const listing = manager.create(SecondaryMarketListing, {
            id: listingId,
            sellerId,
            assetId: dto.assetId,
            productId,
            tokenAddress,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            unitsForSale: dto.unitsForSale,
            pricePerUnit: dto.pricePerUnit,
            expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
            status: ListingStatus.PENDING,
            blockchainStatus: 'PENDING',
          });

          await manager.save(SecondaryMarketListing, listing);
          return {
            listingId,
            productId,
            tokenAddress,
            idempotentReplay: false,
          };
        });
      } catch (error: unknown) {
        if (idempotencyKey && this.isPgUniqueViolation(error)) {
          const existingByKey = await this.listingRepo.findOne({
            where: { sellerId, idempotencyKey },
          });
          if (existingByKey) {
            return {
              listingId: existingByKey.id,
              productId: existingByKey.productId,
              tokenAddress: existingByKey.tokenAddress,
              idempotentReplay: true,
            };
          }
        }
        throw error;
      }
    });
  }

  async confirmListing(
    listingId: string,
    userId: string,
    txHash?: string,
  ): Promise<SecondaryMarketListing> {
    await this.assertSellerWhitelisted(userId);
    const normalizedTxHash = txHash ? txHash.trim().toLowerCase() : undefined;

    return this.listingMutex.runExclusive(async () => {
      if (normalizedTxHash) {
        const existingByHash = await this.listingRepo.findOne({
          where: { txHash: normalizedTxHash },
        });
        if (existingByHash && existingByHash.id !== listingId) {
          throw new ConflictException(
            'Transaction hash is already associated with another listing.',
          );
        }
      }

      const isActive = await this.blockchainService.isListingActive(listingId);
      if (!isActive) {
        throw new BadRequestException(
          'Listing not found or not active on-chain.',
        );
      }

      let wasAlreadyConfirmed = false;

      const savedListing = await this.listingRepo.manager.transaction(
        async (manager: EntityManager) => {
          const lockedListing = await manager.findOne(SecondaryMarketListing, {
            where: { id: listingId },
            lock: { mode: 'pessimistic_write' },
          });

          if (!lockedListing) {
            throw new NotFoundException('Listing record not found.');
          }

          if (lockedListing.sellerId !== userId) {
            throw new BadRequestException(
              'Not authorized to confirm this listing.',
            );
          }

          if (
            lockedListing.status === ListingStatus.ACTIVE &&
            lockedListing.blockchainStatus === 'CONFIRMED' &&
            (!normalizedTxHash ||
              lockedListing.txHash?.toLowerCase() === normalizedTxHash)
          ) {
            wasAlreadyConfirmed = true;
            return lockedListing;
          }

          if (lockedListing.status === ListingStatus.SOLD) {
            throw new ConflictException('Listing has already been sold.');
          }
          if (
            lockedListing.status === ListingStatus.CANCELLED ||
            lockedListing.blockchainStatus === 'CANCELLED'
          ) {
            throw new ConflictException(
              'Listing has been cancelled and cannot be confirmed.',
            );
          }

          if (!lockedListing.productId) {
            const resolved = await this.resolveTrancheContext(
              lockedListing.assetId,
              null,
            );
            lockedListing.productId = resolved.productId;
            lockedListing.tokenAddress = resolved.tokenAddress;
          }

          lockedListing.status = ListingStatus.ACTIVE;
          lockedListing.blockchainStatus = 'CONFIRMED';
          if (normalizedTxHash) {
            lockedListing.txHash = normalizedTxHash;
          }

          return manager.save(SecondaryMarketListing, lockedListing);
        },
      );

      const hydrated = await this.listingRepo.findOne({
        where: { id: savedListing.id },
        relations: ['asset', 'product'],
      });

      if (!wasAlreadyConfirmed) {
        try {
          await this.notificationOrchestrator.buildAndSave(
            savedListing.sellerId,
            'listing.confirmed',
            {
              title: 'Listing Confirmed',
              message: `Your listing for "${hydrated?.asset?.title || 'Asset'}" has been confirmed on-chain.`,
              listingId: savedListing.id,
              productId: savedListing.productId,
              timestamp: new Date(),
            },
          );
        } catch (err: unknown) {
          this.logger.error(
            `Failed to send listing confirmation notification: ${this.formatError(err)}`,
          );
        }
      }

      return hydrated || savedListing;
    });
  }

  async getActiveListingsByAsset(
    assetId: string,
  ): Promise<SecondaryMarketListing[]> {
    return this.listingRepo.find({
      where: { assetId, status: ListingStatus.ACTIVE },
      relations: ['asset', 'product'],
      order: { pricePerUnit: 'ASC' },
    });
  }

  async getListingsBySeller(
    sellerId: string,
  ): Promise<SecondaryMarketListing[]> {
    return this.listingRepo.find({
      where: { sellerId },
      relations: ['asset', 'product'],
      order: { createdAt: 'DESC' },
    });
  }

  async getAllActiveListings(): Promise<SecondaryMarketListing[]> {
    return this.listingRepo.find({
      where: { status: ListingStatus.ACTIVE },
      relations: ['asset', 'product'],
      order: { createdAt: 'DESC' },
    });
  }

  async getListingById(id: string): Promise<SecondaryMarketListing> {
    const listing = await this.listingRepo.findOne({
      where: { id },
      relations: ['asset', 'product'],
    });
    if (!listing) throw new NotFoundException('Listing not found');
    return listing;
  }

  async cancelListing(listingId: string, userId: string): Promise<void> {
    return this.listingMutex.runExclusive(async () => {
      try {
        const result = await this.listingRepo.manager.transaction(
          async (manager) => {
            const listing = await manager.findOne(SecondaryMarketListing, {
              where: { id: listingId },
              lock: { mode: 'pessimistic_write' },
            });

            if (!listing) {
              throw new NotFoundException('Listing not found');
            }
            if (listing.sellerId !== userId) {
              throw new ForbiddenException(
                'Not authorized to cancel this listing.',
              );
            }
            if (listing.status === ListingStatus.SOLD) {
              throw new ConflictException(
                'Cannot cancel a listing that has already been sold.',
              );
            }

            const alreadyCancelled =
              listing.status === ListingStatus.CANCELLED &&
              listing.blockchainStatus === 'CANCELLED';

            if (!alreadyCancelled) {
              await manager.update(
                SecondaryMarketListing,
                { id: listingId },
                {
                  status: ListingStatus.CANCELLED,
                  blockchainStatus: 'CANCELLED',
                },
              );
            }

            const asset = await manager.findOne(Asset, {
              where: { id: listing.assetId },
            });

            return {
              alreadyCancelled,
              assetTitle: asset?.title || 'Asset',
              productId: listing.productId,
            };
          },
        );

        this.logger.log(`Listing ${listingId} marked CANCELLED.`);

        if (!result.alreadyCancelled) {
          try {
            await this.notificationOrchestrator.buildAndSave(
              userId,
              'listing.cancelled',
              {
                title: 'Listing Cancelled',
                message: `Your listing for "${result.assetTitle}" has been cancelled successfully.`,
                listingId,
                productId: result.productId,
                timestamp: new Date(),
              },
            );
          } catch (err: unknown) {
            this.logger.error(
              `Failed to send listing cancellation notification: ${this.formatError(err)}`,
            );
          }
        }
      } catch (error: unknown) {
        if (
          error instanceof NotFoundException ||
          error instanceof ForbiddenException ||
          error instanceof ConflictException
        ) {
          throw error;
        }
        this.logger.error(
          `Failed to cancel listing ${listingId}: ${this.formatError(error)}`,
        );
        throw new InternalServerErrorException('Database cancellation failed.');
      }
    });
  }
}
