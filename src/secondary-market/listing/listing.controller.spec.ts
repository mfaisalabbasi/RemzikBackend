import { BadRequestException } from '@nestjs/common';

jest.mock('./listing.service', () => ({
  ListingService: class ListingService {},
}));

jest.mock('src/auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

import { ListingController } from './listing.controller';

describe('ListingController', () => {
  let controller: ListingController;
  let mockListingService: any;

  beforeEach(() => {
    mockListingService = {
      prepareListing: jest.fn().mockResolvedValue('lst-uuid-1'),
      confirmListing: jest
        .fn()
        .mockResolvedValue({ id: 'lst-uuid-1', status: 'ACTIVE' }),
      getActiveListingsByAsset: jest.fn().mockResolvedValue([]),
      getListingsBySeller: jest.fn().mockResolvedValue([]),
      getAllActiveListings: jest.fn().mockResolvedValue([]),
      getListingById: jest.fn().mockResolvedValue({ id: 'lst-uuid-1' }),
      cancelListing: jest.fn().mockResolvedValue(undefined),
    };

    controller = new ListingController(mockListingService);
  });

  it('throws BadRequestException on prepare when userId is missing', async () => {
    await expect(
      controller.prepare('', { assetId: 'asset-1', unitsForSale: 5 } as any),
    ).rejects.toThrow(BadRequestException);
    expect(mockListingService.prepareListing).not.toHaveBeenCalled();
  });

  it('delegates prepare, confirm, query routes, and cancel to ListingService', async () => {
    const dto: any = {
      assetId: 'asset-1',
      unitsForSale: 10,
      pricePerUnit: 120,
    };
    const prepared = await controller.prepare('user-1', dto);
    expect(prepared).toEqual({ listingId: 'lst-uuid-1' });
    expect(mockListingService.prepareListing).toHaveBeenCalledWith(
      'user-1',
      dto,
    );

    await controller.confirm('lst-uuid-1', '0xtxhash');
    expect(mockListingService.confirmListing).toHaveBeenCalledWith(
      'lst-uuid-1',
      '0xtxhash',
    );

    await controller.getByAsset('asset-1');
    expect(mockListingService.getActiveListingsByAsset).toHaveBeenCalledWith(
      'asset-1',
    );

    await controller.getMyListings('user-1');
    expect(mockListingService.getListingsBySeller).toHaveBeenCalledWith(
      'user-1',
    );

    await controller.getAllActive();
    expect(mockListingService.getAllActiveListings).toHaveBeenCalledTimes(1);

    await controller.getOne('lst-uuid-1');
    expect(mockListingService.getListingById).toHaveBeenCalledWith(
      'lst-uuid-1',
    );

    const cancelled = await controller.cancel('user-1', 'lst-uuid-1');
    expect(cancelled).toEqual({ success: true });
    expect(mockListingService.cancelListing).toHaveBeenCalledWith(
      'lst-uuid-1',
      'user-1',
    );
  });
});
