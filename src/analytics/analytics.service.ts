import { Injectable } from '@nestjs/common';
import { AssetService } from 'src/asset/asset.service';
import { InvestmentService } from 'src/investment/investment.service';
import { PartnerService } from 'src/partner/partner.service';
import { WithdrawalService } from 'src/finance/withdrawal/withdrawal.service';

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly investmentService: InvestmentService,
    private readonly withdrawalService: WithdrawalService,
    private readonly assetService: AssetService,
    private readonly partnerService: PartnerService,
  ) {}

  async getUserAnalytics(userId: string) {
    const [investments, payouts] = await Promise.all([
      this.investmentService.getByUser(userId),
      this.withdrawalService.getByUser(userId),
    ]);

    const totalInvested = investments.reduce(
      (sum, inv) => sum + (Number(inv.amount) || 0),
      0,
    );
    const totalPayouts = payouts.reduce(
      (sum, p) => sum + (Number(p.amount) || 0),
      0,
    );

    return {
      totalInvested,
      totalPayouts,
    };
  }

  async getPartnerAnalytics(partnerId: string) {
    const assets = await this.assetService.getByPartner(partnerId);

    const perAssetTotals = await Promise.all(
      assets.map(async (asset) => {
        const [raised, distributed] = await Promise.all([
          this.investmentService.getTotalByAsset(asset.id),
          this.withdrawalService.getTotalByAsset(asset.id),
        ]);
        return {
          raised: Number(raised) || 0,
          distributed: Number(distributed) || 0,
        };
      }),
    );

    let totalRaised = 0;
    let totalDistributed = 0;
    for (const item of perAssetTotals) {
      totalRaised += item.raised;
      totalDistributed += item.distributed;
    }

    return {
      totalRaised,
      totalDistributed,
      totalAssets: assets.length,
    };
  }

  async getAdminAnalytics() {
    const [totalAUM, investorCount, partnerCount, liveAssets] =
      await Promise.all([
        this.investmentService.getTotalInvested(),
        this.investmentService.countUniqueInvestors(),
        this.partnerService.countPartners(),
        this.assetService.countAssets(),
      ]);

    return {
      totalAUM,
      investorCount,
      partnerCount,
      liveAssets,
    };
  }
}
