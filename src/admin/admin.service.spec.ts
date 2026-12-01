import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'mock-uuid-1234'),
}));

jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: jest.fn().mockImplementation(() => ({
    registerIdentity: jest.fn(),
    toggleFreeze: jest.fn(),
  })),
}));

jest.mock('src/storage/storage.service', () => ({
  StorageService: jest.fn().mockImplementation(() => ({
    uploadFile: jest.fn(),
    deleteFile: jest.fn(),
    getSignedUrl: jest.fn(),
  })),
}));

import { AdminService } from './admin.service';
import { PartnerService } from 'src/partner/partner.service';
import { AssetService } from 'src/asset/asset.service';
import { KycService } from 'src/kyc/kyc.service';
import { WalletService } from 'src/wallet/wallet.service';
import { AuditService } from 'src/audit/audit.service';
import { LedgerService } from 'src/ledger/ledger.service';
import { InvestorProfile } from 'src/investor/investor.entity';
import { Investment } from 'src/investment/investment.entity';
import { Trade } from 'src/secondary-market/trade/trade.entity';
import { Wallet } from 'src/wallet/wallet.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { KycStatus } from 'src/kyc/enums/kyc-status.enum';
import { PartnerProfile } from 'src/partner/partner.entity';
import { PartnerStatus } from 'src/partner/enums/partner-status.enum';
import { Asset } from 'src/asset/asset.entity';
import { AssetStatus } from 'src/asset/enums/asset-status.enum';
import { AuditLog } from 'src/audit/audit.entity';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { User } from 'src/user/user.entity';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { ChainEventLog } from 'src/blockchain/chain-event-log.entity';
import { OracleService } from 'src/secondary-market/trade/oracle.service';
import { RecoveryRequestEntity } from 'src/Recovery/recovery.entity';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

describe('AdminService', () => {
  let service: AdminService;

  let mockPartnerService: any;
  let mockAssetService: any;
  let mockKycService: any;
  let mockWalletService: any;
  let mockAuditService: any;
  let mockLedgerService: any;
  let mockBlockchainService: any;
  let mockOracleService: any;
  let mockNotificationOrchestrator: any;

  let mockInvestorRepo: any;
  let mockInvestmentRepo: any;
  let mockTradeRepo: any;
  let mockWalletRepo: any;
  let mockKycRepo: any;
  let mockPartnerRepo: any;
  let mockAssetRepo: any;
  let mockAuditLogRepo: any;
  let mockChainEventRepo: any;
  let mockRecoveryRequestRepo: any;
  let mockDataSource: any;
  let mockManager: any;

  const adminId = 'admin-001';
  const walletAddress = '0x1111111111111111111111111111111111111111';

  const makeRepo = () => ({
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(async (data) => data),
    update: jest.fn().mockResolvedValue({}),
    createQueryBuilder: jest.fn(),
  });

  beforeEach(async () => {
    mockPartnerService = {
      findAllPending: jest.fn().mockResolvedValue([]),
      approve: jest.fn().mockResolvedValue(undefined),
      reject: jest.fn().mockResolvedValue(undefined),
    };
    mockAssetService = {
      findAllPending: jest.fn().mockResolvedValue([]),
      approve: jest.fn().mockResolvedValue(undefined),
      freeze: jest.fn().mockResolvedValue(undefined),
      getPipelineStats: jest.fn().mockResolvedValue({ pending: 2, active: 5 }),
    };
    mockKycService = {
      findAllPending: jest.fn().mockResolvedValue([]),
      approve: jest.fn().mockResolvedValue(undefined),
      reject: jest.fn().mockResolvedValue(undefined),
    };
    mockWalletService = {};
    mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
      findLatest: jest.fn().mockResolvedValue(null),
    };
    mockLedgerService = {
      record: jest.fn().mockResolvedValue(undefined),
      findByUser: jest.fn().mockResolvedValue([]),
    };
    mockBlockchainService = {
      registerIdentity: jest.fn().mockResolvedValue(undefined),
      toggleFreeze: jest.fn().mockResolvedValue(undefined),
    };
    mockOracleService = {
      syncAssetPriceToOracle: jest.fn().mockResolvedValue(undefined),
    };
    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockInvestorRepo = makeRepo();
    mockInvestmentRepo = makeRepo();
    mockTradeRepo = makeRepo();
    mockWalletRepo = makeRepo();
    mockKycRepo = makeRepo();
    mockPartnerRepo = makeRepo();
    mockAssetRepo = makeRepo();
    mockAuditLogRepo = makeRepo();
    mockChainEventRepo = makeRepo();
    mockRecoveryRequestRepo = makeRepo();

    mockManager = {
      findOne: jest.fn(),
      save: jest.fn(async (_entity, data) => data),
      update: jest.fn().mockResolvedValue({}),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
      query: jest.fn().mockResolvedValue([]),
      manager: {
        findOne: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminService,
        { provide: PartnerService, useValue: mockPartnerService },
        { provide: AssetService, useValue: mockAssetService },
        { provide: KycService, useValue: mockKycService },
        { provide: WalletService, useValue: mockWalletService },
        { provide: AuditService, useValue: mockAuditService },
        { provide: LedgerService, useValue: mockLedgerService },
        {
          provide: getRepositoryToken(InvestorProfile),
          useValue: mockInvestorRepo,
        },
        {
          provide: getRepositoryToken(Investment),
          useValue: mockInvestmentRepo,
        },
        { provide: getRepositoryToken(Trade), useValue: mockTradeRepo },
        { provide: getRepositoryToken(Wallet), useValue: mockWalletRepo },
        { provide: getRepositoryToken(KycProfile), useValue: mockKycRepo },
        {
          provide: getRepositoryToken(PartnerProfile),
          useValue: mockPartnerRepo,
        },
        { provide: getRepositoryToken(Asset), useValue: mockAssetRepo },
        { provide: getRepositoryToken(AuditLog), useValue: mockAuditLogRepo },
        { provide: DataSource, useValue: mockDataSource },
        { provide: BlockchainService, useValue: mockBlockchainService },
        {
          provide: getRepositoryToken(ChainEventLog),
          useValue: mockChainEventRepo,
        },
        { provide: OracleService, useValue: mockOracleService },
        {
          provide: getRepositoryToken(RecoveryRequestEntity),
          useValue: mockRecoveryRequestRepo,
        },
        {
          provide: NotificationOrchestrator,
          useValue: mockNotificationOrchestrator,
        },
      ],
    }).compile();

    service = module.get<AdminService>(AdminService);
  });

  describe('getUrgentQueue', () => {
    it('merges pending KYC, partners, and assets sorted newest first', async () => {
      const t1 = new Date('2026-11-30T10:00:00Z');
      const t2 = new Date('2026-11-30T12:00:00Z');
      const t3 = new Date('2026-11-30T11:00:00Z');

      mockKycService.findAllPending.mockResolvedValueOnce([
        { id: 'kyc-1', user: { fullName: 'Tariq Ali' }, createdAt: t1 },
      ]);
      mockPartnerService.findAllPending.mockResolvedValueOnce([
        { id: 'partner-1', companyName: 'Red Sea Dev', createdAt: t2 },
      ]);
      mockAssetService.findAllPending.mockResolvedValueOnce([
        { id: 'asset-1', title: 'Jeddah Tower Pod', createdAt: t3 },
      ]);

      const queue = await service.getUrgentQueue();

      expect(queue).toHaveLength(3);
      expect(queue[0].id).toBe('partner-1');
      expect(queue[1].id).toBe('asset-1');
      expect(queue[2].id).toBe('kyc-1');
    });
  });

  describe('handleKycAction & approveKyc / rejectKyc', () => {
    it('throws NotFoundException when KYC record does not exist', async () => {
      mockKycRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.handleKycAction(
          { targetId: 'missing', action: AdminAction.APPROVE } as any,
          adminId,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when rejecting KYC without a reason', async () => {
      mockKycRepo.findOne.mockResolvedValueOnce({
        id: 'kyc-1',
        user: { id: 'user-1', walletAddress },
      });

      await expect(
        service.handleKycAction(
          { targetId: 'kyc-1', action: AdminAction.REJECT } as any,
          adminId,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('approves investor KYC, registers identity on-chain, logs audit, and notifies user', async () => {
      const user = { id: 'user-1', walletAddress, isVerified: false };
      mockInvestorRepo.findOne.mockResolvedValueOnce({
        id: 'inv-prof-1',
        user,
      });

      const res = await service.approveKyc('inv-prof-1', adminId);

      expect(res).toEqual({ success: true });
      expect(mockBlockchainService.registerIdentity).toHaveBeenCalledWith(
        walletAddress,
        true,
      );
      expect(user.isVerified).toBe(true);
      expect(mockManager.update).toHaveBeenCalledWith(
        KycProfile,
        { user: { id: 'user-1' } },
        { status: KycStatus.APPROVED },
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId,
          action: AdminAction.KYC_APPROVED,
          targetId: 'inv-prof-1',
        }),
        mockManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'kyc.approved',
        expect.any(Object),
      );
    });

    it('rejects investor KYC, revokes on-chain identity, updates status, and notifies user', async () => {
      const user = { id: 'user-1', walletAddress, isVerified: true };
      mockInvestorRepo.findOne.mockResolvedValueOnce({
        id: 'inv-prof-1',
        user,
      });

      const res = await service.rejectKyc(
        'inv-prof-1',
        'Blurry passport scan',
        adminId,
      );

      expect(res).toEqual({ success: true });
      expect(mockBlockchainService.registerIdentity).toHaveBeenCalledWith(
        walletAddress,
        false,
      );
      expect(user.isVerified).toBe(false);
      expect(mockManager.update).toHaveBeenCalledWith(
        KycProfile,
        { user: { id: 'user-1' } },
        {
          status: KycStatus.REJECTED,
          rejectionReason: 'Blurry passport scan',
        },
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'kyc.rejected',
        expect.any(Object),
      );
    });
  });

  describe('toggleAccountFreeze', () => {
    it('freezes an active investor on-chain and in DB, then logs audit & notification', async () => {
      const user = { id: 'user-1', walletAddress, isActive: true };
      mockInvestorRepo.findOne.mockResolvedValueOnce({
        id: 'inv-prof-1',
        user,
      });

      const res = await service.toggleAccountFreeze(
        'inv-prof-1',
        'AML flag',
        adminId,
      );

      expect(res).toEqual({ success: true, newStatus: 'Frozen' });
      expect(mockBlockchainService.toggleFreeze).toHaveBeenCalledWith(
        walletAddress,
        true,
      );
      expect(user.isActive).toBe(false);
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId,
          action: AdminAction.USER_SUSPENDED,
          targetId: 'inv-prof-1',
          reason: 'AML flag',
        }),
        mockManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'user.frozen',
        expect.any(Object),
      );
    });
  });

  describe('updatePartnerStatus & updateAssetStatus', () => {
    it('approves partner status, registers wallet on-chain, and notifies partner', async () => {
      const partner = {
        id: 'partner-1',
        status: PartnerStatus.PENDING,
        user: { id: 'partner-user-1', walletAddress },
      };
      mockPartnerRepo.findOne.mockResolvedValueOnce(partner);

      const res = await service.updatePartnerStatus(
        'partner-1',
        'approved',
        adminId,
      );

      expect(res.status).toBe(PartnerStatus.APPROVED);
      expect(mockBlockchainService.registerIdentity).toHaveBeenCalledWith(
        walletAddress,
        true,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'partner.approved',
        expect.any(Object),
      );
    });

    it('requires a rejectionReason when setting asset status to REJECTED', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Al Hamdaniyah Villa',
      });

      await expect(
        service.updateAssetStatus('asset-1', AssetStatus.REJECTED, adminId, ''),
      ).rejects.toThrow(BadRequestException);
    });

    it('updates asset status to APPROVED, writes audit log, and notifies partner', async () => {
      const asset = {
        id: 'asset-1',
        title: 'Al Hamdaniyah Villa',
        status: AssetStatus.PENDING,
        partner: { user: { id: 'partner-user-1' } },
      };
      mockAssetRepo.findOne.mockResolvedValueOnce(asset);

      const res = await service.updateAssetStatus(
        'asset-1',
        AssetStatus.APPROVED,
        adminId,
      );

      expect(res.status).toBe(AssetStatus.APPROVED);
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId,
          targetId: 'asset-1',
          action: AdminAction.APPROVE,
        }),
        mockManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'asset.approved',
        expect.any(Object),
      );
    });
  });

  describe('updateAssetPrice', () => {
    it('updates latest product unitPrice, syncs oracle on-chain, logs audit, and notifies partner', async () => {
      const asset = {
        id: 'asset-1',
        title: 'Al Hamdaniyah Complex',
        partner: { user: { id: 'partner-user-1' } },
        products: [
          {
            id: 'prod-old',
            unitPrice: 100,
            createdAt: new Date('2026-10-01T00:00:00Z'),
          },
          {
            id: 'prod-new',
            unitPrice: 120,
            createdAt: new Date('2026-11-01T00:00:00Z'),
          },
        ],
      };

      mockAssetRepo.findOne.mockResolvedValueOnce(asset);
      mockManager.findOne.mockResolvedValueOnce({
        ...asset,
        products: [asset.products[0], { ...asset.products[1], unitPrice: 135 }],
      });

      const updated = await service.updateAssetPrice('asset-1', 135, adminId);

      expect(mockManager.update).toHaveBeenCalledWith(
        'investment_products',
        { id: 'prod-new' },
        { unitPrice: 135 },
      );
      expect(mockOracleService.syncAssetPriceToOracle).toHaveBeenCalledWith(
        'asset-1',
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId,
          targetId: 'asset-1',
          reason: 'Offering unit price adjusted from SAR 120 to SAR 135',
        }),
        mockManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'asset.price_updated',
        expect.any(Object),
      );
      expect(updated?.products?.[1]?.unitPrice).toBe(135);
    });
  });
});
