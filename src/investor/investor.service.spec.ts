import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));

jest.mock('../user/user.entity', () => ({
  User: class User {},
}));

jest.mock('../ownership/ownership.entity', () => ({
  Ownership: class Ownership {},
}));

jest.mock('../distribution/distribution.entity', () => ({
  Distribution: class Distribution {},
}));

jest.mock('src/wallet/wallet.service', () => ({
  WalletService: class WalletService {},
}));

jest.mock('src/investment/investment.service', () => ({
  InvestmentService: class InvestmentService {},
}));

jest.mock('src/investment/enums/investment-status.enum', () => ({
  InvestmentStatus: {
    PENDING: 'PENDING',
    CONFIRMED: 'CONFIRMED',
    FAILED: 'FAILED',
  },
}));

jest.mock('src/ledger/ledger.service', () => ({
  LedgerService: class LedgerService {},
}));

jest.mock('src/secondary-market/trade/trade.service', () => ({
  TradeService: class TradeService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { InvestorService } from './investor.service';
import { InvestmentStatus } from 'src/investment/enums/investment-status.enum';

describe('InvestorService', () => {
  let service: InvestorService;
  let mockInvestorRepo: any;
  let mockOwnershipRepo: any;
  let mockDistributionRepo: any;
  let mockUserRepo: any;
  let mockWalletService: any;
  let mockInvestmentService: any;
  let mockLedgerService: any;
  let mockTradeService: any;
  let mockNotificationOrchestrator: any;

  const rwaToken = '0x4444444444444444444444444444444444444444';

  beforeEach(() => {
    mockUserRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => u),
    };

    mockInvestorRepo = {
      findOne: jest.fn(),
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (p) => ({ id: 'inv-prof-1', ...p })),
      manager: {
        getRepository: jest.fn((entity: any) => {
          if (entity?.name === 'User') return mockUserRepo;
          return mockInvestorRepo;
        }),
      },
    };

    mockOwnershipRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockDistributionRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockWalletService = {
      getWallet: jest.fn().mockResolvedValue({ availableBalance: 2500 }),
    };

    mockInvestmentService = {
      getMyInvestments: jest.fn().mockResolvedValue([]),
    };

    mockLedgerService = {};

    mockTradeService = {
      getUserTrades: jest.fn().mockResolvedValue([]),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new InvestorService(
      mockInvestorRepo,
      mockOwnershipRepo,
      mockDistributionRepo,
      mockWalletService,
      mockInvestmentService,
      mockLedgerService,
      mockTradeService,
      mockNotificationOrchestrator,
    );
  });

  describe('getSecondaryMarketPositions', () => {
    it('throws NotFoundException when investor profile does not exist', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.getSecondaryMarketPositions('missing-user'),
      ).rejects.toThrow(NotFoundException);
    });

    it('filters zero-unit holdings and maps product & token metadata', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce({ id: 'prof-1' });
      mockOwnershipRepo.find.mockResolvedValueOnce([
        {
          id: 'own-zero',
          assetId: 'a-0',
          units: 0,
          asset: { title: 'Zero Holding' },
        },
        {
          id: 'own-1',
          assetId: 'a-1',
          productId: 'prod-1',
          units: 15,
          avgPrice: 100,
          asset: {
            title: 'Al Hamdaniyah Residences',
            imageUrl: '/imgs/hamdaniyah.png',
            products: [
              {
                id: 'prod-1',
                productName: 'Tranche A',
                tokenAddress: rwaToken,
                unitPrice: 120,
                createdAt: new Date('2026-11-01T00:00:00Z'),
              },
            ],
          },
          product: {
            id: 'prod-1',
            productName: 'Tranche A',
            tokenAddress: rwaToken,
            unitPrice: 120,
          },
        },
      ]);

      const positions = await service.getSecondaryMarketPositions('user-1');

      expect(positions).toHaveLength(1);
      expect(positions[0]).toEqual(
        expect.objectContaining({
          id: 'own-1',
          assetId: 'a-1',
          productId: 'prod-1',
          productName: 'Tranche A',
          assetTitle: 'Al Hamdaniyah Residences',
          quantity: 15,
          avgPrice: 100,
          currentPrice: 120,
          tokenAddress: rwaToken,
        }),
      );
    });
  });

  describe('createProfile & updateProfile', () => {
    it('rejects duplicate profile creation', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce({ id: 'existing-prof' });

      await expect(service.createProfile('user-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('creates profile and dispatches investor.profile_created notification', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce(null);

      const created = await service.createProfile('user-1');

      expect(created.id).toBe('inv-prof-1');
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'investor.profile_created',
        expect.objectContaining({ title: 'Investor Profile Initialized' }),
      );
    });

    it('updates user fields and distributionMode and sends notification', async () => {
      const user: any = {
        id: 'user-1',
        name: 'Muhammad Faisal',
        email: 'faisal@example.com',
      };
      const profile: any = { id: 'prof-1', distributionMode: 'OFF_CHAIN' };

      mockUserRepo.findOne.mockResolvedValueOnce(user);
      mockInvestorRepo.findOne.mockResolvedValueOnce(profile);

      const res = await service.updateProfile('user-1', {
        name: 'Faisal Abbasi',
        distributionMode: 'ON_CHAIN',
      });

      expect(user.name).toBe('Faisal Abbasi');
      expect(profile.distributionMode).toBe('ON_CHAIN');
      expect(mockUserRepo.save).toHaveBeenCalledWith(user);
      expect(mockInvestorRepo.save).toHaveBeenCalledWith(profile);
      expect(res).toEqual({
        message: 'Profile updated',
        distributionMode: 'ON_CHAIN',
      });
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'investor.profile_updated',
        expect.objectContaining({ distributionMode: 'ON_CHAIN' }),
      );
    });
  });

  describe('getProfileData & getDashboard', () => {
    it('computes totalInvested from CONFIRMED investments and enriches ON_CHAIN distribution metadata', async () => {
      mockInvestorRepo.findOne
        .mockResolvedValueOnce({
          id: 'prof-1',
          distributionMode: 'ON_CHAIN',
          user: { id: 'user-1', name: 'Faisal', email: 'f@remzik.io' },
        })
        .mockResolvedValueOnce({ id: 'prof-1' });

      mockInvestmentService.getMyInvestments.mockResolvedValueOnce([
        {
          id: 'inv-1',
          amount: 1000,
          status: InvestmentStatus.CONFIRMED,
          asset: { id: 'a-1', title: 'Jeddah Tower', products: [] },
        },
        {
          id: 'inv-2',
          amount: 500,
          status: InvestmentStatus.PENDING,
          asset: { id: 'a-2', title: 'Pending Asset', products: [] },
        },
      ]);

      mockDistributionRepo.find.mockResolvedValueOnce([
        {
          batchId: 'BATCH-9',
          distributionMode: 'ON_CHAIN',
          status: 'READY',
          merkleProof: ['0xproof1'],
          asset: { id: 'a-1' },
        },
      ]);

      const profileData = await service.getProfileData('user-1');

      expect(profileData.totalInvested).toBe(1000);
      expect(profileData.portfolioValue).toBe(1000);
      expect(profileData.activeInvestments).toBe(2);
      expect(profileData.investments[0].batchId).toBe('BATCH-9');
      expect(profileData.investments[0].merkleProof).toEqual(['0xproof1']);
    });

    it('merges primary investment and secondary trade activity sorted by date and capped to 5 items', async () => {
      mockWalletService.getWallet.mockResolvedValueOnce({
        availableBalance: 4500,
      });
      mockInvestmentService.getMyInvestments.mockResolvedValueOnce([
        {
          id: 'inv-1',
          amount: 1000,
          status: InvestmentStatus.CONFIRMED,
          createdAt: '2026-11-20T10:00:00Z',
          asset: { title: 'Asset One' },
        },
      ]);
      mockTradeService.getUserTrades.mockResolvedValueOnce([
        {
          id: 'tr-1',
          totalPrice: 300,
          status: 'COMPLETED',
          executedAt: '2026-11-25T10:00:00Z',
          buyer: { user: { id: 'user-1' } },
          asset: { title: 'Asset One' },
        },
      ]);

      const dash = await service.getDashboard('user-1');

      expect(dash.walletBalance).toBe(4500);
      expect(dash.portfolioValue).toBe(1000);
      expect(dash.activeInvestments).toBe(1);
      expect(dash.recentActivity[0]).toEqual(
        expect.objectContaining({
          title: 'Bought: Asset One',
          amount: -300,
          type: 'SECONDARY',
        }),
      );
      expect(dash.recentActivity[1]).toEqual(
        expect.objectContaining({
          title: 'Investment: Asset One',
          amount: -1000,
          type: 'PRIMARY',
        }),
      );
    });
  });
});
