import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, In } from 'typeorm';
import { InvestorProfile } from './investor.entity';
import { User } from '../user/user.entity';
import { Ownership } from '../ownership/ownership.entity';
import {
  Distribution,
  DistributionMode,
} from '../distribution/distribution.entity';
import type { InvestmentProduct } from '../asset/investment-product.entity';
import { SecondaryMarketListing } from 'src/secondary-market/listing/listing.entity';
import { ListingStatus } from 'src/secondary-market/listing/enums/listing-status.enum';
import { WalletService } from 'src/wallet/wallet.service';
import { InvestmentService } from 'src/investment/investment.service';
import { InvestmentStatus } from 'src/investment/enums/investment-status.enum';
import { LedgerService } from 'src/ledger/ledger.service';
import { TradeService } from 'src/secondary-market/trade/trade.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

interface AssetLike {
  title?: string;
  image?: string;
  imageUrl?: string;
  tokenAddress?: string;
  products?: Array<{
    id: string;
    productName?: string;
    tokenAddress?: string | null;
    unitPrice?: number | string | null;
    expectedYield?: number | string | null;
    createdAt: Date | string;
  }>;
}

interface OwnershipWithPricing extends Ownership {
  avgPrice?: number | string | null;
}

type DistributionWithRelations = Omit<Distribution, 'product'> & {
  product?: Partial<InvestmentProduct> | null;
  productId?: string | null;
};

export interface ActivityItem {
  title: string;
  date: Date | string | number;
  amount: number;
  status: string;
  type: 'PRIMARY' | 'SECONDARY';
}

export interface InvestorDashboardResponse {
  walletBalance: number | string;
  portfolioValue: number;
  activeInvestments: number;
  recentActivity: ActivityItem[];
}

@Injectable()
export class InvestorService {
  private readonly logger = new Logger(InvestorService.name);

  constructor(
    @InjectRepository(InvestorProfile)
    private readonly investorRepo: Repository<InvestorProfile>,

    @InjectRepository(Ownership)
    private readonly ownershipRepo: Repository<Ownership>,

    @InjectRepository(Distribution)
    private readonly distributionRepo: Repository<Distribution>,

    private readonly walletService: WalletService,
    private readonly investmentService: InvestmentService,
    private readonly ledgerService: LedgerService,
    private readonly tradeService: TradeService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private toTimestamp(value: unknown): number {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string' || typeof value === 'number') {
      const parsed = new Date(value).getTime();
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    return 0;
  }

  async getSecondaryMarketPositions(userId: string) {
    const profile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
    });

    if (!profile) throw new NotFoundException('Investor profile not found');

    const pendingCutoff = Date.now() - 10 * 60 * 1000;

    const [holdings, reservedListings] = await Promise.all([
      this.ownershipRepo.find({
        where: { investorId: profile.id },
        relations: ['asset', 'asset.products', 'product'],
      }),
      this.ownershipRepo.manager.find(SecondaryMarketListing, {
        where: {
          sellerId: userId,
          status: In([ListingStatus.ACTIVE, ListingStatus.PENDING]),
        },
      }),
    ]);

    const reservedByScope = new Map<string, number>();
    for (const listing of reservedListings) {
      if (
        listing.status === ListingStatus.PENDING &&
        this.toTimestamp(listing.createdAt) < pendingCutoff
      ) {
        continue;
      }

      const scopeKey = `${listing.assetId}::${listing.productId ?? 'NULL'}`;
      reservedByScope.set(
        scopeKey,
        (reservedByScope.get(scopeKey) ?? 0) +
          Number(listing.unitsForSale || 0),
      );
    }

    return holdings
      .filter((h) => Number(h.units) > 0)
      .map((h) => {
        const asset = h.asset as AssetLike | undefined;
        const holding = h as OwnershipWithPricing;
        const products = asset?.products || [];
        const matchedProduct =
          h.product ||
          (h.productId ? products.find((p) => p.id === h.productId) : null) ||
          null;

        const latestTokenized = [...products]
          .filter((p) => Boolean(p.tokenAddress))
          .sort(
            (a, b) =>
              this.toTimestamp(b.createdAt) - this.toTimestamp(a.createdAt),
          )[0];

        const resolvedProduct = matchedProduct || latestTokenized || null;
        const unitPrice = Number(resolvedProduct?.unitPrice ?? 0);
        const avgPrice = Number(holding.avgPrice ?? unitPrice ?? 0);
        const productId = matchedProduct?.id ?? h.productId ?? null;

        const quantity = Number(h.units);
        const reservedUnits =
          reservedByScope.get(`${h.assetId}::${productId ?? 'NULL'}`) ?? 0;
        const availableUnits = Math.max(0, quantity - reservedUnits);

        return {
          id: h.id,
          assetId: h.assetId,
          productId,
          productName: matchedProduct?.productName ?? null,
          assetTitle: asset?.title || 'Real Estate Unit',
          image: asset?.image || asset?.imageUrl || '/slider/real-estate.jpg',
          quantity,
          reservedUnits,
          availableUnits,
          avgPrice,
          currentPrice: unitPrice || avgPrice,
          pnl: 0,
          tokenAddress:
            matchedProduct?.tokenAddress ||
            asset?.tokenAddress ||
            latestTokenized?.tokenAddress ||
            '',
          product: matchedProduct
            ? {
                id: matchedProduct.id,
                productName: matchedProduct.productName,
                tokenAddress: matchedProduct.tokenAddress || null,
                unitPrice: unitPrice || null,
              }
            : null,
        };
      });
  }

  async createProfile(
    userId: string,
    manager?: EntityManager,
  ): Promise<InvestorProfile> {
    const repo = manager
      ? manager.getRepository(InvestorProfile)
      : this.investorRepo;

    const existing = await repo.findOne({
      where: { user: { id: userId } },
    });

    if (existing) throw new BadRequestException('Profile exists');

    const profile = repo.create({ user: { id: userId } as User });
    const savedProfile = await repo.save(profile);

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'investor.profile_created',
        {
          title: 'Investor Profile Initialized',
          message:
            'Your investor account has been successfully set up and is ready for funding.',
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send investor profile creation notification: ${this.formatError(err)}`,
      );
    }

    return savedProfile;
  }

  async getMyProfile(userId: string): Promise<InvestorProfile> {
    const profile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });
    if (!profile) throw new NotFoundException('Profile not found');
    return profile;
  }

  async getProfileData(userId: string) {
    const profile = await this.getMyProfile(userId);
    const investments = await this.investmentService.getMyInvestments(userId);
    const profileRecord = await this.investorRepo.findOne({
      where: { user: { id: userId } },
    });

    const distRecords = (
      profileRecord
        ? await this.distributionRepo.find({
            where: { investor: { id: profileRecord.id } },
            relations: ['asset', 'product'],
            order: { createdAt: 'DESC' },
          })
        : []
    ) as DistributionWithRelations[];

    const confirmed = investments.filter(
      (inv) => inv.status === InvestmentStatus.CONFIRMED,
    );

    const totalInvested = confirmed.reduce(
      (sum, inv) => sum + Number(inv.amount),
      0,
    );

    return {
      id: profile.user.id,
      name: profile.user.name,
      email: profile.user.email,
      distributionMode: profile.distributionMode || 'OFF_CHAIN',
      totalInvested,
      portfolioValue: totalInvested,
      activeInvestments: investments.length,
      investments: investments.map((inv) => {
        const invAsset = inv.asset as (AssetLike & { id?: string }) | undefined;
        const invAssetId = invAsset?.id || (inv.assetId as string | undefined);
        const matchingDist = distRecords.find(
          (d) =>
            d.distributionMode === 'ON_CHAIN' &&
            d.status !== 'PAID' &&
            ((invAssetId && d.asset?.id === invAssetId) ||
              (inv.batchId && d.batchId === inv.batchId) ||
              (inv.distribution?.batchId &&
                d.batchId === inv.distribution.batchId)),
        );

        const effectiveDist = matchingDist
          ? {
              batchId: matchingDist.batchId || inv.distribution?.batchId,
              distributionMode: matchingDist.distributionMode || 'ON_CHAIN',
              merkleProof:
                matchingDist.merkleProof || inv.distribution?.merkleProof || [],
              status: matchingDist.status,
            }
          : inv.distribution;

        const resolvedStatus = effectiveDist?.status || inv.status;

        const products = Array.isArray(invAsset?.products)
          ? invAsset.products
          : [];
        const matchedProduct =
          (inv.product as Partial<InvestmentProduct> | undefined) ||
          matchingDist?.product ||
          (inv.productId
            ? products.find((p) => p.id === inv.productId)
            : null) ||
          (inv.expectedTokenAddress
            ? products.find(
                (p) =>
                  p.tokenAddress &&
                  p.tokenAddress.toLowerCase() ===
                    String(inv.expectedTokenAddress).toLowerCase(),
              )
            : null) ||
          null;

        const productId =
          matchedProduct?.id ??
          inv.productId ??
          matchingDist?.productId ??
          null;
        const trancheName =
          matchedProduct?.productName ??
          inv.trancheName ??
          inv.productName ??
          null;

        return {
          id: inv.id,
          assetId: invAssetId,
          productId,
          productName: trancheName,
          trancheName,
          assetTitle: inv.assetTitle || invAsset?.title || 'Asset',
          amountInvested: Number(inv.amount),
          status: resolvedStatus,
          distStatus: resolvedStatus,
          image: inv.image || invAsset?.imageUrl || '/slider/real-estate.jpg',
          roi: matchedProduct?.expectedYield ?? inv.roi,
          batchId: effectiveDist?.batchId || inv.batchId || undefined,
          distributionMode:
            effectiveDist?.distributionMode ||
            profile.distributionMode ||
            inv.distributionMode ||
            'OFF_CHAIN',
          merkleProof: effectiveDist?.merkleProof || inv.merkleProof || [],
          distribution: effectiveDist,
        };
      }),
    };
  }

  async updateProfile(
    userId: string,
    data: { name?: string; email?: string; distributionMode?: string },
  ) {
    const userRepo = this.investorRepo.manager.getRepository(User);
    const user = await userRepo.findOne({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (data.name) user.name = data.name;
    if (data.email) user.email = data.email;
    await userRepo.save(user);

    const profile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
    });

    if (profile && data.distributionMode) {
      profile.distributionMode = data.distributionMode as DistributionMode;
      await this.investorRepo.save(profile);
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'investor.profile_updated',
        {
          title: 'Profile Updated',
          message:
            'Your investor account preferences have been successfully updated.',
          distributionMode: data.distributionMode || profile?.distributionMode,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send investor profile update notification: ${this.formatError(err)}`,
      );
    }

    return {
      message: 'Profile updated',
      distributionMode: profile?.distributionMode,
    };
  }

  async getDashboard(userId: string): Promise<InvestorDashboardResponse> {
    const wallet = await this.walletService.getWallet(userId);
    const investments = await this.investmentService.getMyInvestments(userId);
    const trades = await this.tradeService.getUserTrades(userId);

    const confirmed = investments.filter(
      (inv) => inv.status === InvestmentStatus.CONFIRMED,
    );

    const investmentActivity: ActivityItem[] = investments.map((inv) => ({
      title: `Investment: ${inv.asset?.title || inv.assetTitle || 'Asset'}`,
      date: inv.createdAt ?? inv.date ?? 0,
      amount: -Number(inv.amount),
      status: inv.status,
      type: 'PRIMARY',
    }));

    const tradeActivity: ActivityItem[] = trades.map((trade) => {
      const isBuyer = trade.buyer.user.id === userId;
      return {
        title: isBuyer
          ? `Bought: ${trade.asset?.title || 'Shares'}`
          : `Sold: ${trade.asset?.title || 'Shares'}`,
        date: trade.executedAt || trade.createdAt,
        amount: isBuyer ? -Number(trade.totalPrice) : Number(trade.totalPrice),
        status: trade.status,
        type: 'SECONDARY',
      };
    });

    const allActivity = [...investmentActivity, ...tradeActivity]
      .sort((a, b) => this.toTimestamp(b.date) - this.toTimestamp(a.date))
      .slice(0, 5);

    return {
      walletBalance: wallet.availableBalance,
      portfolioValue: confirmed.reduce(
        (sum, inv) => sum + Number(inv.amount),
        0,
      ),
      activeInvestments: confirmed.length,
      recentActivity: allActivity,
    };
  }
}
