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

import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

describe('AnalyticsController', () => {
  let controller: AnalyticsController;
  let mockAnalyticsService: any;

  beforeEach(async () => {
    mockAnalyticsService = {
      getUserAnalytics: jest.fn().mockResolvedValue({
        totalInvested: 1000,
        totalPayouts: 100,
      }),
      getPartnerAnalytics: jest.fn().mockResolvedValue({
        totalRaised: 50000,
        totalDistributed: 5000,
        totalAssets: 1,
      }),
      getAdminAnalytics: jest.fn().mockResolvedValue({
        totalAUM: 1000000,
        investorCount: 50,
        partnerCount: 5,
        liveAssets: 10,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AnalyticsController],
      providers: [
        { provide: AnalyticsService, useValue: mockAnalyticsService },
      ],
    }).compile();

    controller = module.get<AnalyticsController>(AnalyticsController);
  });

  it('delegates GET /analytics/investor/:userId to getUserAnalytics', async () => {
    const res = await controller.investorReport('user-1');
    expect(mockAnalyticsService.getUserAnalytics).toHaveBeenCalledWith(
      'user-1',
    );
    expect(res).toEqual({ totalInvested: 1000, totalPayouts: 100 });
  });

  it('delegates GET /analytics/partner/:partnerId to getPartnerAnalytics', async () => {
    const res = await controller.partnerReport('partner-1');
    expect(mockAnalyticsService.getPartnerAnalytics).toHaveBeenCalledWith(
      'partner-1',
    );
    expect(res).toEqual({
      totalRaised: 50000,
      totalDistributed: 5000,
      totalAssets: 1,
    });
  });

  it('delegates GET /analytics/admin to getAdminAnalytics', async () => {
    const res = await controller.adminReport();
    expect(mockAnalyticsService.getAdminAnalytics).toHaveBeenCalled();
    expect(res).toEqual({
      totalAUM: 1000000,
      investorCount: 50,
      partnerCount: 5,
      liveAssets: 10,
    });
  });
});
