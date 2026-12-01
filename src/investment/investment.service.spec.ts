import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ethers } from 'ethers';

jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: jest.fn().mockImplementation(() => ({
    transferFromTreasuryVault: jest.fn(),
  })),
}));

import { InvestmentService } from './investment.service';
import { Investment } from './investment.entity';
import { AssetToken } from 'src/tokenization/entities/asset-token.entity';
import { Distribution } from '../distribution/distribution.entity';
import { OfferingStatus } from '../asset/enums/investment-product.enum';
import { InvestmentStatus } from './enums/investment-status.enum';
import { SettlementMode } from './dto/create-investment.dto';
import { OwnershipService } from 'src/ownership/ownership.service';
import { WalletService } from 'src/wallet/wallet.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { BlockchainService } from 'src/blockchain/blockchain.service';

describe('InvestmentService', () => {
  let service: InvestmentService;
  let mockInvestmentRepo: any;
  let mockAssetTokenRepo: any;
  let mockDistributionRepo: any;
  let mockQueue: any;
  let mockConfigService: any;
  let mockNotificationOrchestrator: any;
  let mockOwnershipService: any;
  let mockWalletService: any;
  let mockBlockchainService: any;
  let mockDataSource: any;
  let mockManager: any;
  let mockQueryRunner: any;

  const userId = 'user-123';
  const walletAddress = '0x1111111111111111111111111111111111111111';
  const vaultAddress = '0x2222222222222222222222222222222222222222';
  const tokenAddress = '0x3333333333333333333333333333333333333333';
  const usdcAddress = '0x4444444444444444444444444444444444444444';
  const validTxHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const makeTokenQb = (tokenRow: any) => ({
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(tokenRow),
  });

  beforeEach(async () => {
    const defaultTokenRow = {
      id: 'token-row-1',
      assetId: 'asset-1',
      productId: 'prod-1',
      availableShares: 1000,
      sharePrice: 100,
      decimals: 6,
    };

    mockManager = {
      findOne: jest.fn(),
      save: jest.fn(async (_entity, data) => ({
        id: data.id || 'inv-1',
        ...data,
      })),
      create: jest.fn((_entity, data) => ({ id: 'inv-1', ...data })),
      getRepository: jest.fn(() => ({
        createQueryBuilder: jest.fn(() => makeTokenQb(defaultTokenRow)),
      })),
      createQueryBuilder: jest.fn(() => makeTokenQb(defaultTokenRow)),
    };

    mockQueryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      manager: mockManager,
    };

    mockInvestmentRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      save: jest.fn(async (data) => data),
      createQueryBuilder: jest.fn(),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(mockManager)),
      },
    };

    mockAssetTokenRepo = {
      createQueryBuilder: jest.fn(),
    };

    mockDistributionRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    mockQueue = {
      add: jest.fn().mockResolvedValue({}),
    };

    const configMap: Record<string, string> = {
      BLOCKCHAIN_RPC_URL: 'http://127.0.0.1:8545',
      BLOCKCHAIN_CHAIN_ID: '31337',
      DEFAULT_STABLECOIN_ADDRESS: usdcAddress,
      STABLECOIN_DECIMALS: '6',
      INVESTMENT_INTENT_TTL_MINUTES: '15',
      BLOCKCHAIN_CONFIRMATIONS: '1',
    };

    mockConfigService = {
      get: jest.fn((key: string) => configMap[key]),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockOwnershipService = {
      addShares: jest.fn().mockResolvedValue(undefined),
    };

    mockWalletService = {
      getAvailableBalance: jest.fn().mockResolvedValue(10000),
      transfer: jest.fn().mockResolvedValue(undefined),
    };

    mockBlockchainService = {
      transferFromTreasuryVault: jest.fn(),
    };

    mockDataSource = {
      createQueryRunner: jest.fn(() => mockQueryRunner),
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvestmentService,
        {
          provide: getRepositoryToken(Investment),
          useValue: mockInvestmentRepo,
        },
        {
          provide: getRepositoryToken(AssetToken),
          useValue: mockAssetTokenRepo,
        },
        {
          provide: getRepositoryToken(Distribution),
          useValue: mockDistributionRepo,
        },
        { provide: getQueueToken('investment-queue'), useValue: mockQueue },
        { provide: ConfigService, useValue: mockConfigService },
        {
          provide: NotificationOrchestrator,
          useValue: mockNotificationOrchestrator,
        },
        { provide: OwnershipService, useValue: mockOwnershipService },
        { provide: WalletService, useValue: mockWalletService },
        { provide: BlockchainService, useValue: mockBlockchainService },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<InvestmentService>(InvestmentService);
  });

  describe('createInvestment (off-chain)', () => {
    it('rejects ON_CHAIN settlement mode on the off-chain endpoint', async () => {
      await expect(
        service.createInvestment(userId, {
          assetId: 'asset-1',
          amount: 500,
          settlementMode: SettlementMode.ON_CHAIN,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects when wallet balance is insufficient', async () => {
      mockWalletService.getAvailableBalance.mockResolvedValueOnce(100);

      await expect(
        service.createInvestment(userId, {
          assetId: 'asset-1',
          amount: 500,
          settlementMode: SettlementMode.OFF_CHAIN,
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('reserves shares, saves PENDING investment, and enqueues process-investment job', async () => {
      const tokenRow = {
        id: 'token-1',
        assetId: 'asset-1',
        productId: 'prod-1',
        availableShares: 500,
        sharePrice: 100,
      };
      mockManager.getRepository.mockReturnValueOnce({
        createQueryBuilder: jest.fn(() => makeTokenQb(tokenRow)),
      });

      mockManager.findOne
        .mockResolvedValueOnce({ id: 'inv-profile-1', user: { id: userId } })
        .mockResolvedValueOnce({
          id: 'asset-1',
          title: 'Al Hamdaniyah Pod',
          products: [
            {
              id: 'prod-1',
              productName: 'Tranche A',
              offeringStatus: OfferingStatus.ACTIVE,
              unitPrice: 100,
              createdAt: new Date(),
            },
          ],
        });

      mockInvestmentRepo.findOne.mockResolvedValueOnce({
        id: 'inv-1',
        amount: 200,
        asset: { id: 'asset-1', title: 'Al Hamdaniyah Pod', products: [] },
        investor: { user: { id: userId } },
      });

      const result = await service.createInvestment(userId, {
        assetId: 'asset-1',
        productId: 'prod-1',
        amount: 200,
        settlementMode: SettlementMode.OFF_CHAIN,
        transactionId: 'TX-OFF-1',
      } as any);

      expect(result.status).toBe(InvestmentStatus.PENDING);
      expect(tokenRow.availableShares).toBe(498);
      expect(mockQueue.add).toHaveBeenCalledWith(
        'process-investment',
        { investmentId: 'inv-1', productId: 'prod-1' },
        expect.objectContaining({ jobId: 'TX-OFF-1' }),
      );
    });
  });

  describe('createInvestmentIntent (on-chain)', () => {
    it('builds approvalPayload and deposit txPayload with 6-decimal stablecoin amount', async () => {
      mockQueryRunner.manager.findOne
        .mockResolvedValueOnce({
          id: 'inv-profile-1',
          user: { id: userId, walletAddress },
        })
        .mockResolvedValueOnce({
          id: 'asset-1',
          title: 'Jeddah RWA Pod',
          products: [
            {
              id: 'prod-1',
              productName: 'Phase 1',
              offeringStatus: OfferingStatus.ACTIVE,
              treasuryAddress: vaultAddress,
              tokenAddress,
              unitPrice: 100,
              createdAt: new Date(),
            },
          ],
        });

      const res = await service.createInvestmentIntent(userId, {
        assetId: 'asset-1',
        productId: 'prod-1',
        amount: 250,
        walletAddress,
        settlementMode: SettlementMode.ON_CHAIN,
      } as any);

      expect(res.success).toBe(true);
      expect(res.expectedStablecoinAmount).toBe('250000000');
      expect(res.txPayload.to).toBe(vaultAddress);
      expect(res.approvalPayload.to).toBe(usdcAddress);
      expect(mockQueryRunner.commitTransaction).toHaveBeenCalled();
    });
  });

  describe('submitOnChainTransaction & failure share restoration', () => {
    it('rejects submissions from a user who does not own the investment', async () => {
      mockInvestmentRepo.findOne.mockResolvedValueOnce({
        id: 'inv-1',
        status: InvestmentStatus.PENDING,
        investor: { user: { id: 'other-user' } },
      });

      await expect(
        service.submitOnChainTransaction(userId, 'inv-1', validTxHash),
      ).rejects.toThrow(ForbiddenException);
    });

    it('rejects duplicate txHash already bound to another investment', async () => {
      mockInvestmentRepo.findOne
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.PENDING,
          investor: { user: { id: userId } },
        })
        .mockResolvedValueOnce({
          id: 'inv-other',
          txHash: validTxHash,
        });

      await expect(
        service.submitOnChainTransaction(userId, 'inv-1', validTxHash),
      ).rejects.toThrow(ConflictException);
    });

    it('restores reserved shares once when an investment fails', async () => {
      const tokenRow = {
        id: 'token-1',
        assetId: 'asset-1',
        productId: 'prod-1',
        availableShares: 90,
      };
      mockManager.getRepository.mockReturnValueOnce({
        createQueryBuilder: jest.fn(() => makeTokenQb(tokenRow)),
      });

      mockManager.findOne
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.PENDING,
          units: 10,
          productId: 'prod-1',
        })
        .mockResolvedValueOnce({
          id: 'inv-1',
          asset: { id: 'asset-1', title: 'Test Asset' },
          investor: { user: { id: userId } },
        });

      await service.handleInvestmentFailure('inv-1', 'Timed out');

      expect(tokenRow.availableShares).toBe(100);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        userId,
        'investment.failed',
        expect.any(Object),
      );
    });
  });

  describe('verifyOnChainInvestment', () => {
    it('throws NotFoundException when investment does not exist', async () => {
      mockInvestmentRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.verifyOnChainInvestment('missing-id', validTxHash),
      ).rejects.toThrow(NotFoundException);
    });

    it('verifies matching tx, receipt, StablecoinDeposited event, and ERC20 transfers to confirm investment', async () => {
      const expectedAmt = 100_000000n;
      const vaultIface = new ethers.Interface([
        'function deposit(address stablecoin,uint256 amount)',
        'event StablecoinDeposited(address indexed investor,bytes32 indexed propertyId,address indexed stablecoin,uint256 amount,uint256 timestamp)',
      ]);
      const erc20Iface = new ethers.Interface([
        'event Transfer(address indexed from,address indexed to,uint256 value)',
      ]);

      const calldata = vaultIface.encodeFunctionData('deposit', [
        usdcAddress,
        expectedAmt,
      ]);

      const depositEventLog = vaultIface.encodeEventLog(
        vaultIface.getEvent('StablecoinDeposited')!,
        [
          walletAddress,
          ethers.id('PROP-1'),
          usdcAddress,
          expectedAmt,
          1700000000n,
        ],
      );
      const usdcTransferLog = erc20Iface.encodeEventLog(
        erc20Iface.getEvent('Transfer')!,
        [walletAddress, vaultAddress, expectedAmt],
      );
      const shareTransferLog = erc20Iface.encodeEventLog(
        erc20Iface.getEvent('Transfer')!,
        [vaultAddress, walletAddress, expectedAmt],
      );

      const provider = (service as any).provider;
      jest.spyOn(provider, 'getTransaction').mockResolvedValueOnce({
        from: walletAddress,
        to: vaultAddress,
        data: calldata,
        value: 0n,
      } as any);
      jest.spyOn(provider, 'getNetwork').mockResolvedValueOnce({
        chainId: 31337n,
      } as any);
      jest.spyOn(provider, 'getTransactionReceipt').mockResolvedValueOnce({
        status: 1,
        blockNumber: 10,
        blockHash: '0xblockhash',
        logs: [
          {
            address: vaultAddress,
            topics: depositEventLog.topics,
            data: depositEventLog.data,
          },
          {
            address: usdcAddress,
            topics: usdcTransferLog.topics,
            data: usdcTransferLog.data,
          },
          {
            address: tokenAddress,
            topics: shareTransferLog.topics,
            data: shareTransferLog.data,
          },
        ],
      } as any);
      jest.spyOn(provider, 'getBlockNumber').mockResolvedValueOnce(10);

      mockInvestmentRepo.findOne
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.PROCESSING,
          txHash: validTxHash,
          amount: 100,
          units: 100,
          productId: 'prod-1',
          expectedWalletAddress: walletAddress,
          expectedVaultAddress: vaultAddress,
          expectedCalldata: calldata,
          expectedStablecoinAddress: usdcAddress,
          expectedStablecoinAmount: expectedAmt.toString(),
          expectedTokenAddress: tokenAddress,
          expectedTokenAmount: expectedAmt.toString(),
          expectedChainId: '31337',
          asset: {
            id: 'asset-1',
            title: 'Jeddah Pod',
            products: [
              { id: 'prod-1', tokenAddress, treasuryAddress: vaultAddress },
            ],
          },
          investor: { id: 'inv-prof-1', user: { id: userId, walletAddress } },
        })
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.CONFIRMED,
          amount: 100,
          asset: {
            id: 'asset-1',
            title: 'Jeddah Pod',
            partner: { user: { id: 'partner-1' } },
          },
          investor: { user: { id: userId } },
        });

      mockManager.findOne
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.PROCESSING,
          units: 100,
          amount: 100,
          productId: 'prod-1',
        })
        .mockResolvedValueOnce({
          id: 'inv-1',
          status: InvestmentStatus.PROCESSING,
          units: 100,
          amount: 100,
          productId: 'prod-1',
          expectedTokenAddress: tokenAddress,
          asset: {
            id: 'asset-1',
            title: 'Jeddah Pod',
            products: [{ id: 'prod-1', funded: 0, investors: 0 }],
          },
          investor: { id: 'inv-prof-1', user: { id: userId } },
        })
        .mockResolvedValueOnce({
          id: 'asset-1',
          title: 'Jeddah Pod',
        })
        .mockResolvedValueOnce(null);

      const res = await service.verifyOnChainInvestment('inv-1', validTxHash);

      expect(res.success).toBe(true);
      expect(res.status).toBe(InvestmentStatus.CONFIRMED);
      expect(mockOwnershipService.addShares).toHaveBeenCalled();
    });
  });
});
