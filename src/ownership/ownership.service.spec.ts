import { BadRequestException } from '@nestjs/common';
import { IsNull } from 'typeorm';

jest.mock('./ownership.entity', () => ({
  Ownership: class Ownership {},
}));

jest.mock('../investor/investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { OwnershipService } from './ownership.service';

describe('OwnershipService', () => {
  let service: OwnershipService;
  let mockOwnershipRepo: any;
  let mockInvestorRepo: any;
  let mockNotificationOrchestrator: any;
  let mockTxOwnershipRepo: any;
  let mockManager: any;

  beforeEach(() => {
    jest.clearAllMocks();

    mockTxOwnershipRepo = {
      findOne: jest.fn(),
      create: jest.fn((d) => ({ ...d })),
      save: jest.fn(async (o) => ({ id: 'own-tx-1', ...o })),
    };

    mockManager = {
      getRepository: jest.fn(() => mockTxOwnershipRepo),
      findOne: jest.fn(),
    };

    mockOwnershipRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((d) => ({ ...d })),
      save: jest.fn(async (o) => ({ id: 'own-1', ...o })),
      manager: {
        findOne: jest.fn(),
      },
    };

    mockInvestorRepo = {
      findOne: jest.fn(),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new OwnershipService(
      mockOwnershipRepo,
      mockInvestorRepo,
      mockNotificationOrchestrator,
    );
  });

  describe('getInvestorByUserId', () => {
    it('throws BadRequestException when investor profile is not found', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.getInvestorByUserId('missing-user')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('returns investor profile when found', async () => {
      const profile = { id: 'prof-1', user: { id: 'u-1' } };
      mockInvestorRepo.findOne.mockResolvedValueOnce(profile);

      await expect(service.getInvestorByUserId('u-1')).resolves.toBe(profile);
    });
  });

  describe('addShares', () => {
    it('creates a new ownership record with productId IsNull when productId is omitted and sends notification', async () => {
      const investor: any = { id: 'prof-1' };
      const asset: any = { id: 'asset-1', title: 'Jeddah Tower' };

      mockOwnershipRepo.findOne.mockResolvedValueOnce(null);
      mockOwnershipRepo.manager.findOne.mockResolvedValueOnce({
        id: 'prof-1',
        user: { id: 'user-1' },
      });

      await service.addShares(investor, asset, 25);

      expect(mockOwnershipRepo.findOne).toHaveBeenCalledWith({
        where: {
          investorId: 'prof-1',
          assetId: 'asset-1',
          productId: IsNull(),
        },
      });
      expect(mockOwnershipRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          investorId: 'prof-1',
          assetId: 'asset-1',
          productId: null,
          shares: 25,
          units: 25,
        }),
      );
      expect(mockOwnershipRepo.save).toHaveBeenCalled();
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'ownership.shares_added',
        expect.objectContaining({
          assetId: 'asset-1',
          shares: 25,
        }),
      );
    });

    it('increments existing shares and units and sets productId if previously null', async () => {
      const existing: any = {
        id: 'own-1',
        investorId: 'prof-1',
        assetId: 'asset-1',
        productId: null,
        shares: 10,
        units: 10,
      };
      mockTxOwnershipRepo.findOne.mockResolvedValueOnce(existing);
      mockManager.findOne.mockResolvedValueOnce({
        id: 'prof-1',
        user: { id: 'user-1' },
      });

      await service.addShares(
        { id: 'prof-1' } as any,
        { id: 'asset-1', title: 'Al Hamdaniyah Plaza' } as any,
        15,
        mockManager,
        'prod-1',
      );

      expect(existing.shares).toBe(25);
      expect(existing.units).toBe(25);
      expect(existing.productId).toBe('prod-1');
      expect(mockTxOwnershipRepo.save).toHaveBeenCalledWith(existing);
    });
  });

  describe('removeUnits, addUnits, and getUserUnitsForAsset', () => {
    it('throws BadRequestException when ownership record is missing on removeUnits', async () => {
      mockOwnershipRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.removeUnits('prof-1', 'asset-1', 5)).rejects.toThrow(
        /Ownership record not found/,
      );
    });

    it('throws BadRequestException when units exceed available balance on removeUnits', async () => {
      mockOwnershipRepo.findOne.mockResolvedValueOnce({
        id: 'own-1',
        investorId: 'prof-1',
        assetId: 'asset-1',
        units: 3,
      });

      await expect(service.removeUnits('prof-1', 'asset-1', 5)).rejects.toThrow(
        /Insufficient units to remove/,
      );
    });

    it('deducts units and dispatches ownership.units_removed notification', async () => {
      const existing: any = {
        id: 'own-1',
        investorId: 'prof-1',
        assetId: 'asset-1',
        units: 20,
      };
      mockOwnershipRepo.findOne.mockResolvedValueOnce(existing);
      mockOwnershipRepo.manager.findOne.mockResolvedValueOnce({
        id: 'prof-1',
        user: { id: 'user-1' },
      });

      await service.removeUnits('prof-1', 'asset-1', 8, undefined, 'prod-1');

      expect(existing.units).toBe(12);
      expect(mockOwnershipRepo.save).toHaveBeenCalledWith(existing);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'ownership.units_removed',
        expect.objectContaining({
          assetId: 'asset-1',
          productId: 'prod-1',
          units: 8,
        }),
      );
    });

    it('adds units when investor is passed as a userId string', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce({
        id: 'prof-2',
        user: { id: 'user-2' },
      });
      mockOwnershipRepo.findOne.mockResolvedValueOnce(null);

      await service.addUnits('user-2', 'asset-1', 12);

      expect(mockOwnershipRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          investorId: 'prof-2',
          assetId: 'asset-1',
          shares: 12,
          units: 12,
        }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-2',
        'ownership.units_added',
        expect.objectContaining({
          assetId: 'asset-1',
          units: 12,
        }),
      );
    });

    it('returns tranche-specific units or total units across asset rows in getUserUnitsForAsset', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce({ id: 'prof-1' });
      mockOwnershipRepo.findOne.mockResolvedValueOnce({ units: 14 });

      await expect(
        service.getUserUnitsForAsset('user-1', 'asset-1', 'prod-1'),
      ).resolves.toBe(14);

      mockInvestorRepo.findOne.mockResolvedValueOnce({ id: 'prof-1' });
      mockOwnershipRepo.find.mockResolvedValueOnce([
        { units: 10 },
        { units: 6 },
      ]);

      await expect(
        service.getUserUnitsForAsset('user-1', 'asset-1'),
      ).resolves.toBe(16);
    });
  });
});
