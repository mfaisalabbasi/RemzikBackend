import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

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

import { AssetService } from './asset.service';
import { Asset } from './asset.entity';
import { InvestmentProduct } from './investment-product.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { Investment } from 'src/investment/investment.entity';
import { AssetStatus } from './enums/asset-status.enum';
import { StorageService } from '../storage/storage.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

describe('AssetService', () => {
  let service: AssetService;

  let mockAssetRepo: any;
  let mockProductRepo: any;
  let mockPartnerRepo: any;
  let mockInvestmentRepo: any;
  let mockStorageService: any;
  let mockNotificationOrchestrator: any;
  let mockOrgService: any;
  let mockAuditService: any;

  const validAssetId = '11111111-1111-4111-8111-111111111111';
  const userId = 'user-001';
  const orgId = 'org-001';

  const makeQb = (rawOneResult: any = {}, manyResult: any[] = []) => {
    const qb: any = {
      innerJoinAndSelect: jest.fn().mockReturnThis(),
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      leftJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue(rawOneResult),
      getRawMany: jest.fn().mockResolvedValue([]),
      getMany: jest.fn().mockResolvedValue(manyResult),
    };
    return qb;
  };

  beforeEach(async () => {
    mockAssetRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((dto) => ({ ...dto })),
      save: jest.fn(async (entity) => ({
        id: validAssetId,
        createdAt: new Date('2026-11-15T00:00:00Z'),
        updatedAt: new Date('2026-11-15T00:00:00Z'),
        ...entity,
      })),
    };

    mockProductRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    mockPartnerRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };

    mockInvestmentRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => makeQb()),
    };

    mockStorageService = {
      uploadFile: jest.fn(
        async (_file, folder) => `https://s3.test/${folder}/file.pdf`,
      ),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockOrgService = {
      getActiveMembershipForUser: jest.fn().mockResolvedValue({
        organization: { id: orgId, legacyPartnerId: null },
        membership: { role: OrganizationRole.ORG_ADMIN },
      }),
    };

    mockAuditService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AssetService,
        { provide: getRepositoryToken(Asset), useValue: mockAssetRepo },
        {
          provide: getRepositoryToken(InvestmentProduct),
          useValue: mockProductRepo,
        },
        {
          provide: getRepositoryToken(PartnerProfile),
          useValue: mockPartnerRepo,
        },
        {
          provide: getRepositoryToken(Investment),
          useValue: mockInvestmentRepo,
        },
        { provide: StorageService, useValue: mockStorageService },
        {
          provide: NotificationOrchestrator,
          useValue: mockNotificationOrchestrator,
        },
        { provide: OrganizationService, useValue: mockOrgService },
        { provide: OrganizationAuditService, useValue: mockAuditService },
      ],
    }).compile();

    service = module.get<AssetService>(AssetService);
  });

  describe('createAsset', () => {
    const baseDto: any = {
      type: 'COMMERCIAL_REAL_ESTATE',
      title: '  Al Hamdaniyah Plaza  ',
      description: '  Prime retail hub  ',
      totalValue: '2500000',
      location: '  Jeddah  ',
      rentalIncome: '200000',
      assetSize: '1200',
    };

    it('throws ForbiddenException when user has no active organization', async () => {
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce(null);

      await expect(service.createAsset(userId, baseDto, {})).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws ForbiddenException when org member lacks ORG_ADMIN or ORIGINATOR role', async () => {
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce({
        organization: { id: orgId, legacyPartnerId: null },
        membership: { role: OrganizationRole.AUDITOR },
      });

      await expect(service.createAsset(userId, baseDto, {})).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws BadRequestException when totalValue is zero or negative', async () => {
      await expect(
        service.createAsset(userId, { ...baseDto, totalValue: 0 }, {}),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when partner profile is frozen or user is inactive', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        status: 'FROZEN',
        user: { id: userId, isActive: true },
      });

      await expect(service.createAsset(userId, baseDto, {})).rejects.toThrow(
        BadRequestException,
      );
    });

    it('uploads files, trims fields, saves asset in SUBMITTED status, and records audit', async () => {
      const files = {
        galleryImages: [{ originalname: 'img.jpg' }],
        legalDocuments: [{ originalname: 'deed.pdf' }],
      };

      const created = await service.createAsset(userId, baseDto, files, orgId);

      expect(mockStorageService.uploadFile).toHaveBeenCalledTimes(2);
      expect(created.title).toBe('Al Hamdaniyah Plaza');
      expect(created.description).toBe('Prime retail hub');
      expect(created.location).toBe('Jeddah');
      expect(created.totalValue).toBe(2500000);
      expect(created.status).toBe(AssetStatus.SUBMITTED);
      expect(created.galleryImages).toEqual([
        'https://s3.test/assets/gallery/file.pdf',
      ]);
      expect(created.legalDocuments).toEqual([
        'https://s3.test/assets/legal/file.pdf',
      ]);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          actorUserId: userId,
          action: 'ASSET_SUBMITTED',
          entityType: 'Asset',
          entityId: validAssetId,
        }),
      );
    });
  });

  describe('approve, freeze, and reject', () => {
    it('throws NotFoundException when approving a missing asset', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.approve('missing-id')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException when asset is already APPROVED', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: validAssetId,
        title: 'Jeddah Tower',
        status: AssetStatus.APPROVED,
      });

      await expect(service.approve(validAssetId, 'admin-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('approves asset, records audit log, and notifies partner user', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: validAssetId,
        title: 'Jeddah Tower',
        organizationId: orgId,
        status: AssetStatus.SUBMITTED,
        partner: { user: { id: 'partner-user-1' } },
      });

      const res = await service.approve(validAssetId, 'admin-1');

      expect(res.status).toBe(AssetStatus.APPROVED);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          actorUserId: 'admin-1',
          action: 'ASSET_APPROVED',
        }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'asset.approved',
        { asset: 'Jeddah Tower' },
      );
    });

    it('freezes asset and records ASSET_FROZEN audit log', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: validAssetId,
        title: 'Jeddah Tower',
        organizationId: orgId,
        status: AssetStatus.APPROVED,
        partner: { user: { id: 'partner-user-1' } },
      });

      const res = await service.freeze(validAssetId, 'admin-1');

      expect(res.status).toBe(AssetStatus.FREEZ);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ASSET_FROZEN',
          entityId: validAssetId,
        }),
      );
    });

    it('rejects asset, sets rejectionReason, records audit log, and notifies partner', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: validAssetId,
        title: 'Jeddah Tower',
        organizationId: orgId,
        status: AssetStatus.SUBMITTED,
        partner: { user: { id: 'partner-user-1' } },
      });

      const res = await service.reject(
        validAssetId,
        'Incomplete title deed',
        'admin-1',
      );

      expect(res.status).toBe(AssetStatus.REJECTED);
      expect(res.rejectionReason).toBe('Incomplete title deed');
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'asset.rejected',
        expect.objectContaining({ reason: 'Incomplete title deed' }),
      );
    });
  });

  describe('getAssetById document access control', () => {
    const sampleAsset: any = {
      id: validAssetId,
      title: 'Corniche Residence',
      totalValue: 1000000,
      organizationId: orgId,
      partner: { user: { id: 'owner-user' } },
      legalDocuments: ['https://s3.test/legal-1.pdf'],
      financialDocuments: ['https://s3.test/fin-1.pdf'],
      otherDocuments: ['https://s3.test/other-1.pdf'],
    };

    it('throws NotFoundException for non-UUID assetId', async () => {
      await expect(service.getAssetById('not-a-uuid')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('locks legal and financial documents for unauthorized external requester', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({ ...sampleAsset });
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce(null);
      mockInvestmentRepo.findOne.mockResolvedValueOnce(null);

      const res = await service.getAssetById(
        validAssetId,
        'stranger-user',
        false,
      );

      expect(res.legalDocuments).toBeUndefined();
      expect(res.financialDocuments).toBeUndefined();
      expect(res.documents).toEqual([
        {
          title: 'Legal Doc 1',
          url: null,
          type: 'Legal',
          locked: true,
        },
        {
          title: 'Financial Report 1',
          url: null,
          type: 'Financial',
          locked: true,
        },
        {
          title: 'Supporting Doc 1',
          url: 'https://s3.test/other-1.pdf',
          type: 'Other',
          locked: false,
        },
      ]);
    });

    it('exposes legal and financial document URLs when requester is partner owner', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({ ...sampleAsset });

      const res = await service.getAssetById(validAssetId, 'owner-user', false);

      expect(res.legalDocuments).toEqual(['https://s3.test/legal-1.pdf']);
      expect(res.financialDocuments).toEqual(['https://s3.test/fin-1.pdf']);
      expect(res.documents[0]).toMatchObject({
        url: 'https://s3.test/legal-1.pdf',
        locked: false,
      });
    });
  });

  describe('getPipelineStats & getPartnerKPI', () => {
    it('computes dueDiligence count and awaitingTokenization count', async () => {
      mockAssetRepo.count.mockResolvedValueOnce(3);
      mockAssetRepo.find.mockResolvedValueOnce([
        { id: 'a1', status: AssetStatus.APPROVED, products: [{ funded: 0 }] },
        {
          id: 'a2',
          status: AssetStatus.APPROVED,
          products: [{ funded: 50000 }],
        },
        { id: 'a3', status: AssetStatus.APPROVED, products: [] },
      ]);

      const stats = await service.getPipelineStats();
      expect(stats).toEqual({
        dueDiligence: 3,
        awaitingTokenization: 2,
      });
    });

    it('computes partner KPI metrics across scoped assets', async () => {
      mockAssetRepo.find.mockResolvedValueOnce([
        {
          id: 'a1',
          totalValue: 100000,
          status: AssetStatus.APPROVED,
          products: [{ expectedYield: 12 }],
        },
        {
          id: 'a2',
          totalValue: 200000,
          status: AssetStatus.SUBMITTED,
          products: [{ expectedYield: 8 }],
        },
      ]);

      mockInvestmentRepo.createQueryBuilder
        .mockReturnValueOnce(makeQb({ sum: '150000' }))
        .mockReturnValueOnce(makeQb({ sum: '100000' }))
        .mockReturnValueOnce(makeQb({ sum: '50000' }));

      const kpi = await service.getPartnerKPI(userId, orgId);

      expect(kpi).toEqual({
        totalAssets: 2,
        activeFunding: 0,
        fullyFunded: 1,
        pendingCompliance: 1,
        totalRaised: 150000,
        avgROI: 10,
      });
    });
  });
});
