import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

jest.mock('./distribution.entity', () => ({
  Distribution: class Distribution {},
  DistributionMode: { OFF_CHAIN: 'OFF_CHAIN', ON_CHAIN: 'ON_CHAIN' },
}));
jest.mock('../ownership/ownership.entity', () => ({
  Ownership: class Ownership {},
}));
jest.mock('src/wallet/wallet.service', () => ({
  WalletService: class WalletService {},
}));
jest.mock('src/ledger/enums/ledger-source.enum', () => ({
  LedgerSource: { DISTRIBUTION: 'DISTRIBUTION' },
}));
jest.mock('./enums/payout-status.enum', () => ({
  PayoutStatus: { PENDING: 'PENDING', PAID: 'PAID' },
}));
jest.mock('src/investment/investment.entity', () => ({
  Investment: class Investment {},
}));
jest.mock('src/asset/asset.entity', () => ({
  Asset: class Asset {},
}));
jest.mock('src/asset/asset-income.entity', () => ({
  AssetIncome: class AssetIncome {},
}));
jest.mock('src/asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));
jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));
jest.mock('src/investor/investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));
jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));
jest.mock('src/organization/organization.service', () => ({
  OrganizationService: class OrganizationService {},
}));
jest.mock('src/organization/audit.service', () => ({
  OrganizationAuditService: class OrganizationAuditService {},
}));
jest.mock('src/organization/enums/organization.enums', () => ({
  OrganizationRole: {
    ORG_ADMIN: 'ORG_ADMIN',
    FINANCE: 'FINANCE',
    VIEWER: 'VIEWER',
  },
}));

import { DistributionService } from './distribution.service';
import { DistributionMode } from './distribution.entity';
import { PayoutStatus } from './enums/payout-status.enum';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

describe('DistributionService', () => {
  let service: DistributionService;
  let mockInvestmentRepo: any;
  let mockDistributionRepo: any;
  let mockWalletService: any;
  let mockDataSource: any;
  let mockBlockchainService: any;
  let mockNotificationOrchestrator: any;
  let mockOrgService: any;
  let mockAuditService: any;
  let mockManager: any;

  const walletA = '0x1111111111111111111111111111111111111111';
  const walletB = '0x2222222222222222222222222222222222222222';
  const rwaToken = '0x4444444444444444444444444444444444444444';

  beforeEach(() => {
    mockInvestmentRepo = {};
    mockDistributionRepo = {
      findOne: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 2 }),
      find: jest.fn().mockResolvedValue([]),
    };

    mockManager = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((_entity, data) => ({ ...data })),
      save: jest.fn(async (obj) => ({ id: 'dist-1', ...obj })),
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn(),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn(() => ({
        findOne: jest.fn().mockResolvedValue(null),
      })),
    };

    mockWalletService = {
      getAvailableBalance: jest.fn().mockResolvedValue(10_000),
      debitAvailable: jest.fn().mockResolvedValue(undefined),
      credit: jest.fn().mockResolvedValue(undefined),
      creditEarned: jest.fn().mockResolvedValue(undefined),
    };

    mockBlockchainService = {
      recordYieldOnChain: jest.fn().mockResolvedValue({ hash: '0xtx1' }),
      recordYieldWithMerkleOnChain: jest
        .fn()
        .mockResolvedValue({ hash: '0xtx2' }),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockOrgService = {
      getActiveMembershipForUser: jest.fn().mockResolvedValue({
        organization: { id: 'org-1' },
        membership: { role: OrganizationRole.ORG_ADMIN },
      }),
    };

    mockAuditService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    service = new DistributionService(
      mockInvestmentRepo,
      mockDistributionRepo,
      mockWalletService,
      mockDataSource,
      mockBlockchainService,
      mockNotificationOrchestrator,
      mockOrgService,
      mockAuditService,
    );
  });

  describe('triggerYieldDistribution', () => {
    it('rejects when partner wallet balance is insufficient', async () => {
      mockManager.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        organizationId: 'org-1',
        partner: { user: { id: 'partner-1' } },
      });
      mockWalletService.getAvailableBalance.mockResolvedValueOnce(100);

      await expect(
        service.triggerYieldDistribution(
          'partner-1',
          'asset-1',
          500,
          undefined,
          undefined,
          'org-1',
        ),
      ).rejects.toThrow(/Insufficient wallet balance/);
    });

    it('rejects when org member lacks ORG_ADMIN or FINANCE role', async () => {
      mockManager.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        organizationId: 'org-1',
        partner: { user: { id: 'partner-1' } },
      });
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce({
        organization: { id: 'org-1' },
        membership: { role: OrganizationRole.VIEWER },
      });

      await expect(
        service.triggerYieldDistribution(
          'viewer-1',
          'asset-1',
          500,
          undefined,
          undefined,
          'org-1',
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('splits yield proportionally across holders and creates PENDING distribution batch', async () => {
      const asset = {
        id: 'asset-1',
        title: 'Al Hamdaniyah Plaza',
        organizationId: 'org-1',
        partner: { user: { id: 'partner-1' } },
      };

      mockManager.findOne.mockResolvedValueOnce(asset);
      mockManager.find.mockResolvedValueOnce([
        {
          asset,
          productId: 'prod-1',
          units: 75,
          investor: {
            id: 'inv-1',
            distributionMode: DistributionMode.OFF_CHAIN,
            user: { id: 'u-1', walletAddress: walletA },
          },
        },
        {
          asset,
          productId: 'prod-1',
          units: 25,
          investor: {
            id: 'inv-2',
            distributionMode: DistributionMode.ON_CHAIN,
            user: { id: 'u-2', walletAddress: walletB },
          },
        },
      ]);

      const res = await service.triggerYieldDistribution(
        'partner-1',
        'asset-1',
        1000,
        undefined,
        'prod-1',
        'org-1',
      );

      expect(res.success).toBe(true);
      expect(res.totalGrossAmount).toBe(1000);
      expect(res.investorCount).toBe(2);
      expect(mockManager.save).toHaveBeenCalledTimes(2);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'DISTRIBUTION_BATCH_TRIGGERED',
          organizationId: 'org-1',
        }),
      );
    });
  });

  describe('approveDistributionBatch & confirmOnChainClaim', () => {
    it('throws NotFoundException when batch has no PENDING payouts', async () => {
      mockManager.find.mockResolvedValueOnce([]);

      await expect(
        service.approveDistributionBatch('BATCH-NONE'),
      ).rejects.toThrow(NotFoundException);
    });

    it('deducts 1% fee, credits OFF_CHAIN payouts, builds Merkle root for ON_CHAIN payouts, and anchors on-chain', async () => {
      const asset = {
        id: 'asset-1',
        title: 'Jeddah Tower',
        organizationId: 'org-1',
        partner: { user: { id: 'partner-1' } },
        products: [
          { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
        ],
      };

      mockManager.find.mockResolvedValueOnce([
        {
          id: 'p-off',
          batchId: 'BATCH-100',
          productId: 'prod-1',
          amount: 100,
          status: PayoutStatus.PENDING,
          distributionMode: DistributionMode.OFF_CHAIN,
          asset,
          investor: {
            id: 'inv-1',
            distributionMode: DistributionMode.OFF_CHAIN,
            user: { id: 'u-1', walletAddress: walletA },
          },
        },
        {
          id: 'p-on',
          batchId: 'BATCH-100',
          productId: 'prod-1',
          amount: 100,
          status: PayoutStatus.PENDING,
          distributionMode: DistributionMode.ON_CHAIN,
          asset,
          investor: {
            id: 'inv-2',
            distributionMode: DistributionMode.ON_CHAIN,
            user: { id: 'u-2', walletAddress: walletB },
          },
        },
      ]);

      const res = await service.approveDistributionBatch(
        'BATCH-100',
        'admin-1',
        'org-1',
      );

      expect(res.success).toBe(true);
      expect(res.summary.totalGross).toBe(200);
      expect(res.summary.remzikRevenue).toBe(2);
      expect(res.summary.netInvestorPayout).toBe(198);
      expect(res.summary.onChainCount).toBe(1);
      expect(res.summary.merkleRoot).toMatch(/^0x[a-fA-F0-9]{64}$/);
      expect(
        mockBlockchainService.recordYieldWithMerkleOnChain,
      ).toHaveBeenCalledTimes(1);
    });

    it('marks distribution PAID on confirmOnChainClaim and rejects already-PAID claims', async () => {
      const dist: any = {
        id: 'd-claim',
        batchId: 'BATCH-100',
        status: PayoutStatus.PENDING,
      };
      mockManager.findOne
        .mockResolvedValueOnce({ id: 'inv-2' })
        .mockResolvedValueOnce(dist);

      const res = await service.confirmOnChainClaim('BATCH-100', 'u-2');
      expect(res).toEqual({ success: true, status: PayoutStatus.PAID });
      expect(dist.status).toBe(PayoutStatus.PAID);

      mockManager.findOne
        .mockResolvedValueOnce({ id: 'inv-2' })
        .mockResolvedValueOnce({ ...dist, status: PayoutStatus.PAID });

      await expect(
        service.confirmOnChainClaim('BATCH-100', 'u-2'),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
