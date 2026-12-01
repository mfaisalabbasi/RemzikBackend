import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

jest.mock('./partner.entity', () => ({
  PartnerProfile: class PartnerProfile {},
}));

jest.mock('./enums/partner-status.enum', () => ({
  PartnerStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('../storage/storage.service', () => ({
  StorageService: class StorageService {},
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
    COMPLIANCE: 'COMPLIANCE',
    ORIGINATOR: 'ORIGINATOR',
    FINANCE: 'FINANCE',
    VIEWER: 'VIEWER',
  },
}));

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'mock-uuid-1234'),
}));

import { PartnerService } from './partner.service';
import { PartnerStatus } from './enums/partner-status.enum';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

describe('PartnerService', () => {
  let service: PartnerService;
  let mockPartnerRepo: any;
  let mockAssetRepo: any;
  let mockStorageService: any;
  let mockNotificationOrchestrator: any;
  let mockOrgService: any;
  let mockAuditService: any;

  beforeEach(() => {
    jest.clearAllMocks();

    mockPartnerRepo = {
      findOne: jest.fn(),
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (p) => ({ id: p.id || 'partner-1', ...p })),
      count: jest.fn().mockResolvedValue(3),
      find: jest.fn().mockResolvedValue([]),
      manager: {
        save: jest.fn(async (u) => u),
      },
    };

    mockAssetRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockStorageService = {
      uploadFile: jest
        .fn()
        .mockResolvedValue('https://s3.example.com/file.png'),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockOrgService = {
      getActiveMembershipForUser: jest.fn().mockResolvedValue({
        organization: { id: 'org-1', legacyPartnerId: null },
        membership: { role: OrganizationRole.ORG_ADMIN },
      }),
      createOrganization: jest.fn().mockResolvedValue({}),
    };

    mockAuditService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    service = new PartnerService(
      mockPartnerRepo,
      mockAssetRepo,
      mockStorageService,
      mockNotificationOrchestrator,
      mockOrgService,
      mockAuditService,
    );
  });

  describe('createProfile', () => {
    it('rejects duplicate partner profile creation', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({ id: 'existing-partner' });

      await expect(
        service.createProfile('user-1', { companyName: 'Peshawari Co' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates PENDING partner profile, auto-provisions org when none exists, and sends notification', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce(null);
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce(null);

      const created = await service.createProfile('user-1', {
        companyName: 'Al Hamdaniyah Developments',
      });

      expect(created.status).toBe(PartnerStatus.PENDING);
      expect(mockOrgService.createOrganization).toHaveBeenCalledWith('user-1', {
        legalName: 'Al Hamdaniyah Developments',
        tradingName: 'Al Hamdaniyah Developments',
      });
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'partner.created',
        expect.objectContaining({
          companyName: 'Al Hamdaniyah Developments',
        }),
      );
    });
  });

  describe('updateCompany, updateStatus, and getProfileStats', () => {
    it('rejects company update for non-editor org roles such as VIEWER', async () => {
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce({
        organization: { id: 'org-1' },
        membership: { role: OrganizationRole.VIEWER },
      });
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        companyName: 'Old Co',
        status: PartnerStatus.PENDING,
        user: { id: 'user-1' },
      });

      await expect(
        service.updateCompany('user-1', { companyName: 'New Co' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('updates company name when PENDING and logs audit entry', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        companyName: 'Old Co',
        status: PartnerStatus.PENDING,
        user: { id: 'user-1' },
      });

      const updated = await service.updateCompany('user-1', {
        companyName: 'New Jeddah Co',
      });

      expect(updated.companyName).toBe('New Jeddah Co');
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PARTNER_COMPANY_UPDATED',
          organizationId: 'org-1',
        }),
      );
    });

    it('approves partner and sends partner.approved notification on updateStatus', async () => {
      const partner: any = {
        id: 'partner-1',
        companyName: 'Jeddah Assets LLC',
        status: PartnerStatus.PENDING,
        user: { id: 'user-1' },
      };
      mockPartnerRepo.findOne
        .mockResolvedValueOnce(partner)
        .mockResolvedValueOnce(partner);

      await service.updateStatus('partner-1', PartnerStatus.APPROVED);

      expect(partner.status).toBe(PartnerStatus.APPROVED);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'partner.approved',
        expect.objectContaining({ companyName: 'Jeddah Assets LLC' }),
      );
    });

    it('computes totalAssets, totalFunding, and totalInvestors in getProfileStats', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        user: { id: 'user-1' },
      });
      mockAssetRepo.find.mockResolvedValueOnce([
        { id: 'a-1', totalValue: 25000 },
        { id: 'a-2', totalValue: 15000 },
      ]);

      const stats = await service.getProfileStats('user-1');

      expect(stats).toEqual({
        totalAssets: 2,
        totalFunding: 40000,
        totalInvestors: 4,
      });
    });
  });

  describe('uploadAvatar & uploadBusinessDocs', () => {
    it('throws BadRequestException when avatar file is missing', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        user: { id: 'user-1' },
      });

      await expect(
        service.uploadAvatar('user-1', undefined as any),
      ).rejects.toThrow(/No file uploaded/);
    });

    it('uploads sanitized avatar, saves partner profile, and logs audit', async () => {
      mockPartnerRepo.findOne.mockResolvedValueOnce({
        id: 'partner-1',
        avatar: null,
        user: { id: 'user-1' },
      });
      mockStorageService.uploadFile.mockResolvedValueOnce(
        'https://s3.example.com/partner/avatars/mock-uuid-1234-1700000000.png',
      );

      const res = await service.uploadAvatar('user-1', {
        originalname: 'avatar.png',
        buffer: Buffer.from('img'),
      } as any);

      expect(res.url).toContain('mock-uuid-1234');
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'PARTNER_AVATAR_UPDATED' }),
      );
    });

    it('throws NotFoundException when partner profile does not exist', async () => {
      mockOrgService.getActiveMembershipForUser.mockResolvedValueOnce(null);
      mockPartnerRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.getMyProfile('missing-user')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
