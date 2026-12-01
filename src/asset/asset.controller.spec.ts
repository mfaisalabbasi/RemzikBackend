import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';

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

import { AssetController } from './asset.controller';
import { AssetService } from './asset.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { KycGuard } from 'src/auth/guards/kyc.guard';
import { UserRole } from '../user/enums/user-role.enum';

describe('AssetController', () => {
  let controller: AssetController;
  let mockAssetService: any;

  const orgId = 'org-jeddah-01';

  beforeEach(async () => {
    mockAssetService = {
      createAsset: jest.fn().mockResolvedValue({ id: 'asset-1' }),
      approve: jest
        .fn()
        .mockResolvedValue({ id: 'asset-1', status: 'APPROVED' }),
      reject: jest
        .fn()
        .mockResolvedValue({ id: 'asset-1', status: 'REJECTED' }),
      freeze: jest.fn().mockResolvedValue({ id: 'asset-1', status: 'FREEZ' }),
      getAssetsByPartner: jest.fn().mockResolvedValue([]),
      getPartnerInvestors: jest.fn().mockResolvedValue([]),
      getPartnerWithdrawals: jest.fn().mockResolvedValue([]),
      getRecentActivity: jest.fn().mockResolvedValue([]),
      getPartnerKPI: jest.fn().mockResolvedValue({}),
      getPartnerLiveFunding: jest.fn().mockResolvedValue([]),
      getPartnerPerformance: jest.fn().mockResolvedValue({}),
      getPartnerFundingTable: jest.fn().mockResolvedValue([]),
      getPartnerFunding: jest.fn().mockResolvedValue([]),
      getPartnerDistributions: jest.fn().mockResolvedValue([]),
      getPartnerDocuments: jest.fn().mockResolvedValue([]),
      getApprovedAssets: jest.fn().mockResolvedValue([]),
      getAssetById: jest.fn().mockResolvedValue({ id: 'asset-1' }),
    };

    const allowGuard = { canActivate: jest.fn(() => true) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AssetController],
      providers: [{ provide: AssetService, useValue: mockAssetService }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allowGuard)
      .overrideGuard(RolesGuard)
      .useValue(allowGuard)
      .overrideGuard(KycGuard)
      .useValue(allowGuard)
      .compile();

    controller = module.get<AssetController>(AssetController);
  });

  describe('create & header organization extraction', () => {
    it('extracts trimmed x-organization-id string header and falls back to req.user.id', async () => {
      const req = { user: { id: 'user-from-id' } };
      const headers = { 'x-organization-id': `  ${orgId}  ` };
      const dto: any = { title: 'Test Asset', totalValue: 500000 };

      await controller.create(req, headers, dto, undefined);

      expect(mockAssetService.createAsset).toHaveBeenCalledWith(
        'user-from-id',
        dto,
        {},
        orgId,
      );
    });

    it('handles array x-organization-id header and prefers req.user.userId', async () => {
      const req = { user: { userId: 'user-from-userId', id: 'user-from-id' } };
      const headers = { 'x-organization-id': [orgId, 'org-second'] };
      const dto: any = { title: 'Test Asset', totalValue: 500000 };
      const files = { galleryImages: [{ originalname: 'photo.png' }] };

      await controller.create(req, headers, dto, files);

      expect(mockAssetService.createAsset).toHaveBeenCalledWith(
        'user-from-userId',
        dto,
        files,
        orgId,
      );
    });
  });

  describe('updateStatus', () => {
    const adminReq = { user: { userId: 'admin-1' } };

    it('routes APPROVED to assetService.approve', async () => {
      await controller.updateStatus(adminReq, 'asset-1', {
        status: 'APPROVED',
      } as any);
      expect(mockAssetService.approve).toHaveBeenCalledWith(
        'asset-1',
        'admin-1',
      );
    });

    it('routes REJECTED with reason to assetService.reject', async () => {
      await controller.updateStatus(adminReq, 'asset-1', {
        status: 'REJECTED',
        reason: 'Missing valuation',
      } as any);
      expect(mockAssetService.reject).toHaveBeenCalledWith(
        'asset-1',
        'Missing valuation',
        'admin-1',
      );
    });

    it('routes FREEZ to assetService.freeze', async () => {
      await controller.updateStatus(adminReq, 'asset-1', {
        status: 'FREEZ',
      } as any);
      expect(mockAssetService.freeze).toHaveBeenCalledWith(
        'asset-1',
        'admin-1',
      );
    });

    it('throws BadRequestException on invalid status', () => {
      expect(() =>
        controller.updateStatus(adminReq, 'asset-1', {
          status: 'INVALID_STATUS',
        } as any),
      ).toThrow(BadRequestException);
    });
  });

  describe('partner endpoints & getAsset', () => {
    const partnerReq = { user: { userId: 'partner-user-1' } };
    const headers = { 'x-organization-id': orgId };

    it('delegates all static partner GET endpoints with userId and orgId', async () => {
      await controller.getPartnerAssets(partnerReq, headers);
      await controller.getPartnerInvestors(partnerReq, headers);
      await controller.getWithdrawals(partnerReq, headers);
      await controller.getRecentActivity(partnerReq, headers);
      await controller.getPartnerKPI(partnerReq, headers);
      await controller.getLiveFunding(partnerReq, headers);
      await controller.getPerformance(partnerReq, headers);
      await controller.getFundingTable(partnerReq, headers);
      await controller.getPartnerFunding(partnerReq, headers);
      await controller.getPartnerDistributions(partnerReq, headers);
      await controller.getPartnerDocuments(partnerReq, headers);

      expect(mockAssetService.getAssetsByPartner).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerInvestors).toHaveBeenCalledWith(
        'partner-user-1',
        undefined,
        orgId,
      );
      expect(mockAssetService.getPartnerWithdrawals).toHaveBeenCalledWith(
        'partner-user-1',
        undefined,
        orgId,
      );
      expect(mockAssetService.getRecentActivity).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerKPI).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerLiveFunding).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerPerformance).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerFundingTable).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerFunding).toHaveBeenCalledWith(
        'partner-user-1',
        undefined,
        orgId,
      );
      expect(mockAssetService.getPartnerDistributions).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
      expect(mockAssetService.getPartnerDocuments).toHaveBeenCalledWith(
        'partner-user-1',
        orgId,
      );
    });

    it('passes isAdmin = true to getAssetById when req.user.role is ADMIN', async () => {
      const adminReq = { user: { userId: 'admin-99', role: UserRole.ADMIN } };
      await controller.getAsset(adminReq, headers, 'asset-77');

      expect(mockAssetService.getAssetById).toHaveBeenCalledWith(
        'asset-77',
        'admin-99',
        true,
        orgId,
      );
    });

    it('passes isAdmin = false to getAssetById for non-admin users', async () => {
      const investorReq = {
        user: { userId: 'inv-42', role: UserRole.INVESTOR },
      };
      await controller.getAsset(investorReq, {}, 'asset-77');

      expect(mockAssetService.getAssetById).toHaveBeenCalledWith(
        'asset-77',
        'inv-42',
        false,
        undefined,
      );
    });
  });
});
