import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

jest.mock('./listing.entity', () => ({
  SecondaryMarketListing: class SecondaryMarketListing {},
}));

jest.mock('../../ownership/ownership.service', () => ({
  OwnershipService: class OwnershipService {},
}));

jest.mock('./enums/listing-status.enum', () => ({
  ListingStatus: {
    PENDING: 'PENDING',
    ACTIVE: 'ACTIVE',
    CANCELLED: 'CANCELLED',
    SOLD: 'SOLD',
  },
}));

jest.mock('src/audit/audit.service', () => ({
  AuditService: class AuditService {},
}));

jest.mock('src/audit/enums/audit-action.enum', () => ({
  AdminAction: {
    LISTING_CREATED: 'LISTING_CREATED',
  },
}));

jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('src/asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('src/asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('src/user/user.entity', () => ({
  User: class User {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { ListingService } from './listing.service';
import { ListingStatus } from './enums/listing-status.enum';
import { AdminAction } from 'src/audit/enums/audit-action.enum';

describe('ListingService', () => {
  let service: ListingService;
  let mockListingRepo: any;
  let mockAssetRepo: any;
  let mockProductRepo: any;
  let mockOwnershipService: any;
  let mockAuditService: any;
  let mockBlockchainService: any;
  let mockConfigService: any;
  let mockUserRepo: any;
  let mockNotificationOrchestrator: any;
  let mockTxManager: any;
  let mockDeleteQb: any;

  const rwaToken = '0x4444444444444444444444444444444444444444';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    jest.clearAllMocks();

    mockDeleteQb = {
      delete: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
    };

    mockTxManager = {
      create: jest.fn((_entity, data) => ({ ...data })),
      save: jest.fn(async (obj) => ({ id: obj.id || 'lst-created', ...obj })),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => mockDeleteQb),
    };

    mockListingRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn(async (l) => ({ ...l })),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(mockTxManager)),
      },
    };

    mockAssetRepo = {
      findOne: jest.fn(),
    };

    mockProductRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    mockOwnershipService = {
      getUserUnitsForAsset: jest.fn().mockResolvedValue(50),
    };

    mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    mockBlockchainService = {
      isListingActive: jest.fn().mockResolvedValue(true),
    };

    mockConfigService = {
      get: jest.fn(),
    };

    mockUserRepo = {};

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new ListingService(
      mockListingRepo,
      mockAssetRepo,
      mockProductRepo,
      mockOwnershipService,
      mockAuditService,
      mockBlockchainService,
      mockConfigService,
      mockUserRepo,
      mockNotificationOrchestrator,
    );
  });

  describe('getReservedUnits & prepareListing', () => {
    it('sums unitsForSale across ACTIVE listings in getReservedUnits', async () => {
      mockListingRepo.find.mockResolvedValueOnce([
        { unitsForSale: 10 },
        { unitsForSale: 15 },
      ]);

      await expect(
        service.getReservedUnits('seller-1', 'asset-1', 'prod-1'),
      ).resolves.toBe(25);
    });

    it('rejects prepareListing when tranche does not belong to asset', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.prepareListing('seller-1', {
          assetId: 'asset-1',
          productId: 'wrong-prod',
          unitsForSale: 5,
          pricePerUnit: 100,
        } as any),
      ).rejects.toThrow(/Selected investment product tranche/);
    });

    it('rejects prepareListing when requested units exceed available unreserved units', async () => {
      mockProductRepo.find.mockResolvedValueOnce([
        { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
      ]);
      mockOwnershipService.getUserUnitsForAsset.mockResolvedValueOnce(30);
      mockTxManager.find.mockResolvedValueOnce([
        { unitsForSale: 15 },
        { unitsForSale: 10 },
      ]);

      await expect(
        service.prepareListing('seller-1', {
          assetId: 'asset-1',
          unitsForSale: 10,
          pricePerUnit: 100,
        } as any),
      ).rejects.toThrow(/Insufficient available units/);
    });

    it('creates a PENDING listing and returns generated listingId', async () => {
      mockProductRepo.find.mockResolvedValueOnce([
        { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
      ]);
      mockOwnershipService.getUserUnitsForAsset.mockResolvedValueOnce(40);
      mockTxManager.find.mockResolvedValueOnce([{ unitsForSale: 10 }]);

      const listingId = await service.prepareListing('seller-1', {
        assetId: 'asset-1',
        unitsForSale: 20,
        pricePerUnit: 150,
      } as any);

      expect(typeof listingId).toBe('string');
      expect(listingId.length).toBeGreaterThan(0);
      expect(mockTxManager.create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: listingId,
          sellerId: 'seller-1',
          assetId: 'asset-1',
          productId: 'prod-1',
          tokenAddress: rwaToken,
          unitsForSale: 20,
          pricePerUnit: 150,
          status: ListingStatus.PENDING,
          blockchainStatus: 'PENDING',
        }),
      );
      expect(mockTxManager.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('createListing, confirmListing, and cancelListing', () => {
    it('rejects createListing when listing is not active on-chain', async () => {
      mockBlockchainService.isListingActive.mockResolvedValueOnce(false);

      await expect(
        service.createListing(
          'seller-1',
          { assetId: 'asset-1', unitsForSale: 10, pricePerUnit: 100 } as any,
          txHash,
          'lst-1',
        ),
      ).rejects.toThrow(/Listing not found or not active on-chain/);
    });

    it('creates ACTIVE listing, logs audit, and sends listing.created notification', async () => {
      mockBlockchainService.isListingActive.mockResolvedValueOnce(true);
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Al Hamdaniyah Residences',
      });
      mockProductRepo.find.mockResolvedValueOnce([
        { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
      ]);

      const created = await service.createListing(
        'seller-1',
        {
          assetId: 'asset-1',
          unitsForSale: 10,
          pricePerUnit: 120,
          expiresAt: '2026-12-31T00:00:00Z',
        } as any,
        txHash,
        'lst-1',
      );

      expect(created.id).toBe('lst-1');
      expect(created.status).toBe(ListingStatus.ACTIVE);
      expect(created.txHash).toBe(txHash);
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: 'seller-1',
          targetId: 'lst-1',
          action: AdminAction.LISTING_CREATED,
        }),
        mockTxManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'seller-1',
        'listing.created',
        expect.objectContaining({ listingId: 'lst-1' }),
      );
    });

    it('confirms PENDING listing, populates missing tranche metadata, sets ACTIVE, and notifies seller', async () => {
      mockBlockchainService.isListingActive.mockResolvedValueOnce(true);
      const pendingListing: any = {
        id: 'lst-2',
        sellerId: 'seller-1',
        assetId: 'asset-1',
        productId: null,
        tokenAddress: null,
        status: ListingStatus.PENDING,
        asset: { title: 'Jeddah Tower' },
      };
      mockListingRepo.findOne.mockResolvedValueOnce(pendingListing);
      mockProductRepo.find.mockResolvedValueOnce([
        { id: 'prod-9', tokenAddress: rwaToken, createdAt: new Date() },
      ]);

      const confirmed = await service.confirmListing('lst-2', txHash);

      expect(confirmed.status).toBe(ListingStatus.ACTIVE);
      expect(confirmed.blockchainStatus).toBe('CONFIRMED');
      expect(confirmed.productId).toBe('prod-9');
      expect(confirmed.tokenAddress).toBe(rwaToken);
      expect(confirmed.txHash).toBe(txHash);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'seller-1',
        'listing.confirmed',
        expect.objectContaining({ listingId: 'lst-2' }),
      );
    });

    it('throws NotFoundException on cancelListing or getListingById when absent', async () => {
      mockListingRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getListingById('missing')).rejects.toThrow(
        NotFoundException,
      );

      mockListingRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        service.cancelListing('missing', 'seller-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('deletes listing, sends listing.cancelled notification, and wraps DB delete errors', async () => {
      mockListingRepo.findOne.mockResolvedValueOnce({
        id: 'lst-3',
        sellerId: 'seller-1',
        productId: 'prod-1',
        asset: { title: 'Jeddah Tower' },
      });

      await service.cancelListing('lst-3', 'seller-1');
      expect(mockListingRepo.delete).toHaveBeenCalledWith({ id: 'lst-3' });
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'seller-1',
        'listing.cancelled',
        expect.objectContaining({ listingId: 'lst-3' }),
      );

      mockListingRepo.findOne.mockResolvedValueOnce({
        id: 'lst-4',
        sellerId: 'seller-1',
        asset: { title: 'Jeddah Tower' },
      });
      mockListingRepo.delete.mockRejectedValueOnce(new Error('FK lock'));

      await expect(service.cancelListing('lst-4', 'seller-1')).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });
});
