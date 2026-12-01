import { Test, TestingModule } from '@nestjs/testing';

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'mock-uuid-1234'),
}));

jest.mock('src/storage/storage.service', () => ({
  StorageService: jest.fn().mockImplementation(() => ({
    uploadFile: jest.fn(),
    deleteFile: jest.fn(),
    getSignedUrl: jest.fn(),
  })),
}));

jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: jest.fn().mockImplementation(() => ({
    registerIdentity: jest.fn(),
    toggleFreeze: jest.fn(),
    transferFromTreasuryVault: jest.fn(),
  })),
}));

import { AnalyticsService } from './analytics.service';
import { InvestmentService } from 'src/investment/investment.service';
import { WithdrawalService } from 'src/finance/withdrawal/withdrawal.service';
import { AssetService } from 'src/asset/asset.service';
import { PartnerService } from 'src/partner/partner.service';

describe('AnalyticsService', () => {
  let service: AnalyticsService;
  let mockInvestmentService: any;
  let mockWithdrawalService: any;
  let mockAssetService: any;
  let mockPartnerService: any;

  beforeEach(async () => {
    mockInvestmentService = {
      getByUser: jest.fn().mockResolvedValue([]),
      getTotalByAsset: jest.fn().mockResolvedValue(0),
      getTotalInvested: jest.fn().mockResolvedValue(0),
      countUniqueInvestors: jest.fn().mockResolvedValue(0),
    };

    mockWithdrawalService = {
      getByUser: jest.fn().mockResolvedValue([]),
      getTotalByAsset: jest.fn().mockResolvedValue(0),
    };

    mockAssetService = {
      getByPartner: jest.fn().mockResolvedValue([]),
      countAssets: jest.fn().mockResolvedValue(0),
    };

    mockPartnerService = {
      countPartners: jest.fn().mockResolvedValue(0),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: InvestmentService, useValue: mockInvestmentService },
        { provide: WithdrawalService, useValue: mockWithdrawalService },
        { provide: AssetService, useValue: mockAssetService },
        { provide: PartnerService, useValue: mockPartnerService },
      ],
    }).compile();

    service = module.get<AnalyticsService>(AnalyticsService);
  });

  describe('getUserAnalytics', () => {
    it('sums numeric investment amounts and payout amounts for a user', async () => {
      mockInvestmentService.getByUser.mockResolvedValueOnce([
        { amount: '1500.50' },
        { amount: 2500 },
      ]);
      mockWithdrawalService.getByUser.mockResolvedValueOnce([
        { amount: '300.25' },
        { amount: 150.75 },
      ]);

      const result = await service.getUserAnalytics('user-101');

      expect(mockInvestmentService.getByUser).toHaveBeenCalledWith('user-101');
      expect(mockWithdrawalService.getByUser).toHaveBeenCalledWith('user-101');
      expect(result).toEqual({
        totalInvested: 4000.5,
        totalPayouts: 451,
      });
    });

    it('returns zeros when a user has no investments or payouts', async () => {
      const result = await service.getUserAnalytics('user-empty');

      expect(result).toEqual({
        totalInvested: 0,
        totalPayouts: 0,
      });
    });
  });

  describe('getPartnerAnalytics', () => {
    it('aggregates totalRaised, totalDistributed, and totalAssets across partner assets', async () => {
      mockAssetService.getByPartner.mockResolvedValueOnce([
        { id: 'asset-1' },
        { id: 'asset-2' },
      ]);
      mockInvestmentService.getTotalByAsset
        .mockResolvedValueOnce(100000)
        .mockResolvedValueOnce(250000);
      mockWithdrawalService.getTotalByAsset
        .mockResolvedValueOnce(12000)
        .mockResolvedValueOnce(28000);

      const result = await service.getPartnerAnalytics('partner-01');

      expect(mockAssetService.getByPartner).toHaveBeenCalledWith('partner-01');
      expect(mockInvestmentService.getTotalByAsset).toHaveBeenCalledTimes(2);
      expect(mockWithdrawalService.getTotalByAsset).toHaveBeenCalledTimes(2);
      expect(result).toEqual({
        totalRaised: 350000,
        totalDistributed: 40000,
        totalAssets: 2,
      });
    });

    it('returns zeros when a partner has no assets', async () => {
      mockAssetService.getByPartner.mockResolvedValueOnce([]);

      const result = await service.getPartnerAnalytics('partner-none');

      expect(result).toEqual({
        totalRaised: 0,
        totalDistributed: 0,
        totalAssets: 0,
      });
    });
  });

  describe('getAdminAnalytics', () => {
    it('returns platform-wide AUM, investor count, partner count, and live asset count', async () => {
      mockInvestmentService.getTotalInvested.mockResolvedValueOnce(5250000);
      mockInvestmentService.countUniqueInvestors.mockResolvedValueOnce(142);
      mockPartnerService.countPartners.mockResolvedValueOnce(18);
      mockAssetService.countAssets.mockResolvedValueOnce(27);

      const result = await service.getAdminAnalytics();

      expect(result).toEqual({
        totalAUM: 5250000,
        investorCount: 142,
        partnerCount: 18,
        liveAssets: 27,
      });
    });
  });
});
