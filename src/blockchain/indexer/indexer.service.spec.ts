jest.mock('@privy-io/node', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({
    wallets: () => ({
      create: jest.fn(),
    }),
  })),
}));

jest.mock('../chain-event-log.entity', () => ({
  ChainEventLog: class ChainEventLog {},
}));

jest.mock('../../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

import { IndexerService } from './indexer.service';

describe('IndexerService', () => {
  let service: IndexerService;
  let mockDataSource: any;
  let mockIndexerRouter: any;
  let mockBlockchainService: any;
  let mockProvider: any;
  let mockEventRepo: any;
  let mockProductRepo: any;

  const registryAddr = '0x8888888888888888888888888888888888888888';
  const factoryAddr = '0x9999999999999999999999999999999999999999';
  const marketplaceAddr = '0x1212121212121212121212121212121212121212';
  const tokenAddr = '0x4444444444444444444444444444444444444444';

  beforeEach(() => {
    mockProvider = {
      getBlockNumber: jest.fn(),
      getLogs: jest.fn(),
    };

    mockEventRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockResolvedValue(undefined),
    };

    mockProductRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockDataSource = {
      getRepository: jest.fn((entity: any) => {
        if (entity?.name === 'ChainEventLog') return mockEventRepo;
        if (entity?.name === 'InvestmentProduct') return mockProductRepo;
        return mockEventRepo;
      }),
    };

    mockIndexerRouter = {
      routeEvent: jest.fn().mockResolvedValue('AssetPodDeployed'),
    };

    mockBlockchainService = {
      getProvider: jest.fn(() => mockProvider),
      getRegistryAddress: jest.fn(() => registryAddr),
      getFactoryAddress: jest.fn(() => factoryAddr),
      getMarketplaceAddress: jest.fn(() => marketplaceAddr),
    };

    service = new IndexerService(
      mockDataSource,
      mockIndexerRouter,
      mockBlockchainService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('onModuleInit', () => {
    it('starts listening without blocking', async () => {
      const listenSpy = jest
        .spyOn(service as any, 'startListening')
        .mockResolvedValueOnce(undefined);

      await service.onModuleInit();
      expect(listenSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('pollNewBlocks', () => {
    it('returns early when startBlock is ahead of latestBlock', async () => {
      mockProvider.getBlockNumber.mockResolvedValueOnce(100);
      mockEventRepo.find.mockResolvedValueOnce([{ blockNumber: 100 }]);

      await (service as any).pollNewBlocks();

      expect(mockProvider.getLogs).not.toHaveBeenCalled();
    });

    it('caps block range to MAX_BLOCK_RANGE (2000) and skips already-processed logs', async () => {
      mockProvider.getBlockNumber.mockResolvedValueOnce(5000);
      mockEventRepo.find.mockResolvedValueOnce([{ blockNumber: 999 }]);
      mockProductRepo.find.mockResolvedValueOnce([
        {
          tokenAddress: tokenAddr,
          treasuryAddress: null,
          governanceAddress: null,
        },
      ]);

      const dupLog = {
        address: factoryAddr,
        topics: ['0xtopic1'],
        data: '0x00',
        transactionHash: '0xtx1',
        blockNumber: 1005,
        index: 0,
      };

      const newLog = {
        address: tokenAddr,
        topics: ['0xtopic2'],
        data: '0x01',
        transactionHash: '0xtx2',
        blockNumber: 1010,
        index: 1,
      };

      mockProvider.getLogs.mockResolvedValueOnce([dupLog, newLog]);
      mockEventRepo.findOne
        .mockResolvedValueOnce({ id: 'existing-1' })
        .mockResolvedValueOnce(null);

      mockIndexerRouter.routeEvent.mockResolvedValueOnce('Transfer');

      await (service as any).pollNewBlocks();

      expect(mockProvider.getLogs).toHaveBeenCalledWith({
        fromBlock: 1000,
        toBlock: 3000,
        address: expect.arrayContaining([
          registryAddr,
          factoryAddr,
          marketplaceAddr,
          tokenAddr,
        ]),
      });

      expect(mockIndexerRouter.routeEvent).toHaveBeenCalledTimes(1);
      expect(mockIndexerRouter.routeEvent).toHaveBeenCalledWith(
        tokenAddr,
        ['0xtopic2'],
        '0x01',
        '0xtx2',
        1010,
      );

      expect(mockEventRepo.save).toHaveBeenCalledTimes(1);
      expect(mockEventRepo.save).toHaveBeenCalledWith({
        txHash: '0xtx2',
        eventName: 'Transfer',
        contractName: 'AssetToken',
        blockNumber: 1010,
        logIndex: 1,
        eventData: {
          contractName: 'AssetToken',
          topics: ['0xtopic2'],
          data: '0x01',
          address: tokenAddr,
        },
      });
    });
  });
});
