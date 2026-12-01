jest.mock('../../../secondary-market/listing/listing.entity', () => ({
  SecondaryMarketListing: class SecondaryMarketListing {},
}));
jest.mock(
  '../../../secondary-market/listing/enums/listing-status.enum',
  () => ({
    ListingStatus: { ACTIVE: 'ACTIVE', PENDING: 'PENDING' },
  }),
);
jest.mock('../../../secondary-market/trade/trade.service', () => ({
  TradeService: class TradeService {},
}));
jest.mock('../../../ownership/ownership.service', () => ({
  OwnershipService: class OwnershipService {},
}));
jest.mock('../../../blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

import { MarketplaceHandler } from './marketplace.handler';

describe('MarketplaceHandler', () => {
  let handler: MarketplaceHandler;
  let mockDataSource: any;
  let mockListingRepo: any;
  let mockTradeService: any;
  let mockOwnershipService: any;
  let mockBlockchainService: any;

  const seller = '0x3333333333333333333333333333333333333333';
  const buyer = '0x4444444444444444444444444444444444444444';
  const token = '0x2222222222222222222222222222222222222222';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockListingRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (l) => l),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockDataSource = {
      getRepository: jest.fn(() => mockListingRepo),
    };

    mockTradeService = {
      syncOnChainTrade: jest.fn().mockResolvedValue(undefined),
    };

    mockOwnershipService = {
      getInvestorByUserId: jest
        .fn()
        .mockResolvedValue({ id: 'investor-buyer-1' }),
    };

    mockBlockchainService = {};

    handler = new MarketplaceHandler(
      mockDataSource,
      mockTradeService,
      mockOwnershipService,
      mockBlockchainService,
    );
  });

  it('activates a listing on handleListingCreated and deletes it on handleListingCancelled', async () => {
    const listing: any = { id: 'lst-1', status: 'PENDING' };
    mockListingRepo.findOne.mockResolvedValueOnce(listing);

    await handler.handleListingCreated('lst-1', seller, token, 50n, txHash);
    expect(listing.status).toBe('ACTIVE');
    expect(listing.blockchainStatus).toBe('CONFIRMED');
    expect(listing.txHash).toBe(txHash);
    expect(mockListingRepo.save).toHaveBeenCalledWith(listing);

    mockListingRepo.findOne.mockResolvedValueOnce({ id: 'lst-1' });
    await handler.handleListingCancelled('lst-1', txHash);
    expect(mockListingRepo.delete).toHaveBeenCalledWith({ id: 'lst-1' });
  });

  it('syncs off-chain and on-chain trade executions via OwnershipService and TradeService', async () => {
    await handler.handleTradeExecuted('lst-1', seller, buyer, 1000n, txHash);
    expect(mockOwnershipService.getInvestorByUserId).toHaveBeenCalledWith(
      buyer,
    );
    expect(mockTradeService.syncOnChainTrade).toHaveBeenCalledWith(
      'lst-1',
      { id: 'investor-buyer-1' },
      txHash,
    );

    await handler.handleOnChainTradeExecuted('lst-2', buyer, 5n, 500n, txHash);
    expect(mockTradeService.syncOnChainTrade).toHaveBeenCalledWith(
      'lst-2',
      { id: 'investor-buyer-1' },
      txHash,
    );
  });
});
