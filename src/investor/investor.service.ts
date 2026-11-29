import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager } from 'typeorm';
import { InvestorProfile } from './investor.entity';
import { User } from '../user/user.entity';
import { Ownership } from '../ownership/ownership.entity';
import { Distribution } from '../distribution/distribution.entity';
import { WalletService } from 'src/wallet/wallet.service';
import { InvestmentService } from 'src/investment/investment.service';
import { InvestmentStatus } from 'src/investment/enums/investment-status.enum';
import { LedgerService } from 'src/ledger/ledger.service';
import { TradeService } from 'src/secondary-market/trade/trade.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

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

  async getSecondaryMarketPositions(userId: string) {
    const profile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
    });

    if (!profile) throw new NotFoundException('Investor profile not found');

    const holdings = await this.ownershipRepo.find({
      where: { investorId: profile.id },
      relations: ['asset', 'asset.products', 'product'],
    });

    return holdings
      .filter((h) => Number(h.units) > 0)
      .map((h) => {
        const products = h.asset?.products || [];
        const matchedProduct =
          h.product ||
          (h.productId ? products.find((p) => p.id === h.productId) : null) ||
          null;

        const latestTokenized = [...products]
          .filter((p) => Boolean(p.tokenAddress))
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0];

        const resolvedProduct = matchedProduct || latestTokenized || null;
        const unitPrice = Number((resolvedProduct as any)?.unitPrice ?? 0);
        const avgPrice = Number((h as any).avgPrice ?? unitPrice ?? 0);

        return {
          id: h.id,
          assetId: h.assetId,
          productId: matchedProduct?.id ?? h.productId ?? null,
          productName: matchedProduct?.productName ?? null,
          assetTitle: h.asset?.title || 'Real Estate Unit',
          image:
            (h.asset as any).image ||
            (h.asset as any).imageUrl ||
            '/slider/real-estate.jpg',
          quantity: Number(h.units),
          avgPrice,
          currentPrice: unitPrice || avgPrice,
          pnl: 0,
          tokenAddress:
            matchedProduct?.tokenAddress ||
            (h.asset as any)?.tokenAddress ||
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

    // 🛡️ NOTIFICATION: Inform investor profile created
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
    } catch (err) {
      this.logger.error(
        `Failed to send investor profile creation notification: ${err}`,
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

    const distRecords = profileRecord
      ? await this.distributionRepo.find({
          where: { investor: { id: profileRecord.id } },
          relations: ['asset', 'product'],
          order: { createdAt: 'DESC' },
        })
      : [];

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
      investments: investments.map((inv: any) => {
        const invAssetId = inv.asset?.id || inv.assetId;
        const matchingDist = distRecords.find(
          (d: any) =>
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

        const products = Array.isArray(inv.asset?.products)
          ? inv.asset.products
          : [];
        const matchedProduct =
          inv.product ||
          (matchingDist as any)?.product ||
          (inv.productId
            ? products.find((p: any) => p.id === inv.productId)
            : null) ||
          (inv.expectedTokenAddress
            ? products.find(
                (p: any) =>
                  p.tokenAddress &&
                  p.tokenAddress.toLowerCase() ===
                    String(inv.expectedTokenAddress).toLowerCase(),
              )
            : null) ||
          null;

        const productId =
          matchedProduct?.id ??
          inv.productId ??
          (matchingDist as any)?.productId ??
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
          assetTitle: inv.assetTitle || inv.asset?.title || 'Asset',
          amountInvested: Number(inv.amount),
          status: resolvedStatus,
          distStatus: resolvedStatus,
          image: inv.image || inv.asset?.imageUrl || '/slider/real-estate.jpg',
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
      profile.distributionMode = data.distributionMode as any;
      await this.investorRepo.save(profile);
    }

    // 🛡️ NOTIFICATION: Inform investor profile updated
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
    } catch (err) {
      this.logger.error(
        `Failed to send investor profile update notification: ${err}`,
      );
    }

    return {
      message: 'Profile updated',
      distributionMode: profile?.distributionMode,
    };
  }

  async getDashboard(userId: string) {
    const wallet = await this.walletService.getWallet(userId);
    const investments = await this.investmentService.getMyInvestments(userId);
    const trades = await this.tradeService.getUserTrades(userId);

    const confirmed = investments.filter(
      (inv) => inv.status === InvestmentStatus.CONFIRMED,
    );

    const investmentActivity = investments.map((inv) => ({
      title: `Investment: ${inv.asset?.title || 'Asset'}`,
      date: inv.createdAt,
      amount: -Number(inv.amount),
      status: inv.status,
      type: 'PRIMARY',
    }));

    const tradeActivity = trades.map((trade) => {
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
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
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
