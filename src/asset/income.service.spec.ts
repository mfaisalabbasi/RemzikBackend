import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { IncomeService } from './income.service';
import { IncomeController } from './income.controller';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

describe('IncomeService & IncomeController', () => {
  let service: IncomeService;
  let controller: IncomeController;

  let mockIncomeRepo: any;
  let mockAssetRepo: any;
  let mockPartnerRepo: any;
  let mockOrgService: any;
  let mockAuditService: any;

  const userId = 'user-001';
  const orgId = 'org-001';
  const assetId = 'asset-001';
  const incomeId = 'inc-001';

  beforeEach(() => {
    mockIncomeRepo = {
      create: jest.fn((dto) => ({ ...dto })),
      save: jest.fn(async (entity) => ({
        id: incomeId,
        createdAt: new Date('2026-11-25T00:00:00Z'),
        ...entity,
      })),
      find: jest.fn().mockResolvedValue([]),
    };

    mockAssetRepo = {
      findOne: jest.fn(),
    };

    mockPartnerRepo = {
      findOne: jest.fn().mockResolvedValue(null),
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

    service = new IncomeService(
      mockIncomeRepo,
      mockAssetRepo,
      mockPartnerRepo,
      mockOrgService,
      mockAuditService,
    );

    controller = new IncomeController(service);
  });

  describe('IncomeService.createReport', () => {
    const validDto: any = {
      assetId,
      grossAmount: 50000,
      expenses: 12000,
      period: '2026-Q4',
      documentUrl: 'https://s3.test/reports/q4.pdf',
    };

    const ownedAsset: any = {
      id: assetId,
      organizationId: orgId,
      partner: { id: 'partner-001' },
    };

    it('throws BadRequestException when expenses are equal to or greater than grossAmount', async () => {
      await expect(
        service.createReport(
          userId,
          { ...validDto, grossAmount: 10000, expenses: 10000 },
          orgId,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createReport(
          userId,
          { ...validDto, grossAmount: 8000, expenses: 12000 },
          orgId,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when underlying asset does not exist', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.createReport(userId, validDto, orgId),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when active org role is not ORG_ADMIN or FINANCE', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(ownedAsset);
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce({
        organization: { id: orgId, legacyPartnerId: null },
        membership: { role: 'VIEWER' },
      });

      await expect(
        service.createReport(userId, validDto, orgId),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws ForbiddenException when asset belongs to another organization', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: assetId,
        organizationId: 'other-org',
        partner: { id: 'other-partner' },
      });

      await expect(
        service.createReport(userId, validDto, orgId),
      ).rejects.toThrow(ForbiddenException);
    });

    it('creates report with computed netAmount, isDistributed=false, and records audit log', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(ownedAsset);

      const saved = await service.createReport(userId, validDto, orgId);

      expect(saved.netAmount).toBe(38000);
      expect(saved.isDistributed).toBe(false);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: orgId,
          actorUserId: userId,
          action: 'ASSET_INCOME_REPORT_CREATED',
          entityType: 'AssetIncome',
          entityId: incomeId,
          metadata: {
            assetId,
            period: '2026-Q4',
            grossAmount: 50000,
            expenses: 12000,
            netAmount: 38000,
          },
        }),
      );
    });
  });

  describe('IncomeService.getAssetHistory', () => {
    it('throws NotFoundException when asset does not exist', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.getAssetHistory('missing-asset', userId, orgId),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when user is neither partner owner nor active org member', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: assetId,
        organizationId: orgId,
        partner: { user: { id: 'different-user' } },
      });
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce(null);

      await expect(
        service.getAssetHistory(assetId, userId, orgId),
      ).rejects.toThrow(ForbiddenException);
    });

    it('returns income history ordered by createdAt DESC for authorized user', async () => {
      const historyRows = [
        { id: 'inc-2', netAmount: 20000 },
        { id: 'inc-1', netAmount: 15000 },
      ];
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: assetId,
        organizationId: orgId,
        partner: { user: { id: userId } },
      });
      mockIncomeRepo.find.mockResolvedValueOnce(historyRows);

      const result = await service.getAssetHistory(assetId, userId, orgId);

      expect(result).toEqual(historyRows);
      expect(mockIncomeRepo.find).toHaveBeenCalledWith({
        where: { asset: { id: assetId } },
        order: { createdAt: 'DESC' },
        relations: ['asset'],
      });
    });
  });

  describe('IncomeController', () => {
    it('throws UnauthorizedException when request has no userId or id', async () => {
      await expect(
        controller.submitReport({ user: {} }, {}, {} as any),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        controller.getHistory({ user: {} }, {}, 'asset-1'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('delegates submitReport with userId, dto, and trimmed x-organization-id', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        organizationId: orgId,
        partner: { id: 'partner-1' },
      });
      const dto: any = {
        assetId: 'asset-1',
        grossAmount: 25000,
        expenses: 5000,
        period: '2026-Q4',
        documentUrl: 'https://s3.test/doc.pdf',
      };

      const res = await controller.submitReport(
        { user: { userId: 'partner-user-1' } },
        { 'x-organization-id': `  ${orgId}  ` },
        dto,
      );

      expect(res.netAmount).toBe(20000);
      expect(mockOrgService.getActiveMembershipForUser).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
    });

    it('delegates getHistory with assetId, userId, and first element of array header', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-9',
        organizationId: orgId,
        partner: { user: { id: 'user-fallback-2' } },
      });
      mockIncomeRepo.find.mockResolvedValueOnce([{ id: 'inc-9' }]);

      const res = await controller.getHistory(
        { user: { id: 'user-fallback-2' } },
        { 'x-organization-id': [orgId, 'org-extra'] },
        'asset-9',
      );

      expect(res).toEqual([{ id: 'inc-9' }]);
    });
  });
});
