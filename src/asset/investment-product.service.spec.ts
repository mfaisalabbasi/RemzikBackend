import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

import { InvestmentProductService } from './investment-product.service';
import { InvestmentProduct } from './investment-product.entity';
import { Asset } from './asset.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { AssetStatus } from './enums/asset-status.enum';
import {
  EligibilityTier,
  OfferingStatus,
  ReviewGateStatus,
} from './enums/investment-product.enum';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

describe('InvestmentProductService', () => {
  let service: InvestmentProductService;

  let mockProductRepo: any;
  let mockAssetRepo: any;
  let mockPartnerRepo: any;
  let mockOrgService: any;
  let mockAuditService: any;

  const userId = 'user-001';
  const orgId = 'org-001';
  const assetId = 'asset-001';
  const productId = 'prod-001';

  const makeQb = (manyResult: any[] = []) => ({
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(manyResult),
  });

  beforeEach(async () => {
    mockProductRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((dto) => ({ ...dto })),
      save: jest.fn(async (entity) => ({
        id: productId,
        createdAt: new Date('2026-11-20T00:00:00Z'),
        ...entity,
      })),
      createQueryBuilder: jest.fn(() => makeQb()),
    };

    mockAssetRepo = {
      findOne: jest.fn(),
    };

    mockPartnerRepo = {
      findOne: jest.fn().mockResolvedValue({
        id: 'partner-001',
        status: 'ACTIVE',
        user: { id: userId, isActive: true },
      }),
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
        InvestmentProductService,
        {
          provide: getRepositoryToken(InvestmentProduct),
          useValue: mockProductRepo,
        },
        { provide: getRepositoryToken(Asset), useValue: mockAssetRepo },
        {
          provide: getRepositoryToken(PartnerProfile),
          useValue: mockPartnerRepo,
        },
        { provide: OrganizationService, useValue: mockOrgService },
        { provide: OrganizationAuditService, useValue: mockAuditService },
      ],
    }).compile();

    service = module.get<InvestmentProductService>(InvestmentProductService);
  });

  describe('createProductForAsset', () => {
    const validDto: any = {
      productName: '  Al Hamdaniyah Senior Tranche  ',
      offeringStructure: 'MUDARABAH',
      minimumInvestment: 5000,
      targetRaise: 100000,
      durationMonths: 24,
      expectedYield: 11.5,
      managementFeePercent: 1.5,
      eligibilityTier: EligibilityTier.INSTITUTIONAL,
      riskDisclosureSummary: '  Standard RWA disclosure  ',
      tokenSupply: 1000,
      symbol: '  rmzk-a  ',
    };

    const approvedAsset: any = {
      id: assetId,
      organizationId: orgId,
      status: AssetStatus.APPROVED,
      partner: { id: 'partner-001' },
    };

    it('throws BadRequestException when minimumInvestment exceeds targetRaise', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(approvedAsset);

      await expect(
        service.createProductForAsset(
          userId,
          assetId,
          { ...validDto, minimumInvestment: 150000, targetRaise: 100000 },
          orgId,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when underlying asset is not APPROVED', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        ...approvedAsset,
        status: AssetStatus.SUBMITTED,
      });

      await expect(
        service.createProductForAsset(userId, assetId, validDto, orgId),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when unitPrice * tokenSupply mismatches targetRaise by more than 0.05', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(approvedAsset);

      await expect(
        service.createProductForAsset(
          userId,
          assetId,
          {
            ...validDto,
            targetRaise: 100000,
            tokenSupply: 1000,
            unitPrice: 90,
          },
          orgId,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('derives unitPrice from targetRaise and tokenSupply, normalizes symbol, and records audit log', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(approvedAsset);

      const created = await service.createProductForAsset(
        userId,
        assetId,
        validDto,
        orgId,
      );

      expect(created.productName).toBe('Al Hamdaniyah Senior Tranche');
      expect(created.symbol).toBe('RMZK-A');
      expect(created.tokenSupply).toBe(1000);
      expect(created.unitPrice).toBe(100);
      expect(created.offeringStatus).toBe(OfferingStatus.PENDING_APPROVAL);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          actorUserId: userId,
          action: 'INVESTMENT_PRODUCT_CREATED',
          entityType: 'InvestmentProduct',
          entityId: productId,
        }),
      );
    });

    it('throws ForbiddenException when org member role is not permitted to structure products', async () => {
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce({
        organization: { id: orgId, legacyPartnerId: null },
        membership: { role: 'VIEWER' },
      });
      mockAssetRepo.findOne.mockResolvedValueOnce(approvedAsset);

      await expect(
        service.createProductForAsset(userId, assetId, validDto, orgId),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('updateProductReviews', () => {
    const makeProduct = (overrides: any = {}) => ({
      id: productId,
      legalReviewStatus: ReviewGateStatus.PENDING_REVIEW,
      shariahReviewStatus: ReviewGateStatus.PENDING_REVIEW,
      offeringStatus: OfferingStatus.PENDING_APPROVAL,
      asset: {
        id: assetId,
        organizationId: orgId,
        status: AssetStatus.APPROVED,
      },
      partner: { id: 'partner-001', user: { id: 'partner-user-1' } },
      ...overrides,
    });

    it('throws NotFoundException when product does not exist', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.updateProductReviews('missing-prod', {}, userId, orgId),
      ).rejects.toThrow(NotFoundException);
    });

    it('blocks activating offering unless asset, legal, and shariah reviews are all APPROVED', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(
        makeProduct({
          legalReviewStatus: ReviewGateStatus.APPROVED,
          shariahReviewStatus: ReviewGateStatus.PENDING_REVIEW,
        }),
      );

      await expect(
        service.updateProductReviews(
          productId,
          { offeringStatus: OfferingStatus.ACTIVE } as any,
          userId,
          orgId,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('transitions offeringStatus to APPROVED when both legal and shariah reviews are APPROVED', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(makeProduct());

      const updated = await service.updateProductReviews(
        productId,
        {
          legalReviewStatus: ReviewGateStatus.APPROVED,
          shariahReviewStatus: ReviewGateStatus.APPROVED,
        } as any,
        userId,
        orgId,
      );

      expect(updated.offeringStatus).toBe(OfferingStatus.APPROVED);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          actorUserId: userId,
          action: 'INVESTMENT_PRODUCT_REVIEW_UPDATED',
          entityId: productId,
        }),
      );
    });

    it('sets offeringStatus to REJECTED when either review gate is REJECTED', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(makeProduct());

      const updated = await service.updateProductReviews(
        productId,
        { shariahReviewStatus: ReviewGateStatus.REJECTED } as any,
        userId,
        orgId,
      );

      expect(updated.offeringStatus).toBe(OfferingStatus.REJECTED);
    });
  });
});
