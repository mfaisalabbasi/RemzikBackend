import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';

jest.mock('./entities/asset-token.entity', () => ({
  AssetToken: class AssetToken {},
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('../asset/enums/asset-status.enum', () => ({
  AssetStatus: {
    DRAFT: 'DRAFT',
    PENDING_REVIEW: 'PENDING_REVIEW',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../asset/enums/investment-product.enum', () => ({
  OfferingStatus: {
    DRAFT: 'DRAFT',
    ACTIVE: 'ACTIVE',
    PAUSED: 'PAUSED',
    CLOSED: 'CLOSED',
  },
  ReviewGateStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('src/secondary-market/trade/oracle.service', () => ({
  OracleService: class OracleService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { TokenizationService } from './tokenization.service';
import { AssetStatus } from '../asset/enums/asset-status.enum';
import {
  OfferingStatus,
  ReviewGateStatus,
} from '../asset/enums/investment-product.enum';

describe('TokenizationService', () => {
  let service: TokenizationService;
  let mockTokenRepo: any;
  let mockAssetRepo: any;
  let mockProductRepo: any;
  let mockBlockchainService: any;
  let mockConfigService: any;
  let mockOracleService: any;
  let mockNotificationOrchestrator: any;
  let mockTxManager: any;

  const registryAddress = '0x1111111111111111111111111111111111111111';
  const tokenAddress = '0x2222222222222222222222222222222222222222';
  const treasuryAddress = '0x3333333333333333333333333333333333333333';
  const governanceAddress = '0x4444444444444444444444444444444444444444';

  const buildApprovedProduct = (overrides: Record<string, any> = {}) => ({
    id: 'prod-1',
    productName: 'Jeddah Tower Tranche A',
    symbol: 'JTTA',
    tokenSupply: 1000,
    unitPrice: 100,
    targetRaise: 100000,
    metadataHash: 'ipfs://QmTestHash',
    tokenAddress: null,
    legalReviewStatus: ReviewGateStatus.APPROVED,
    shariahReviewStatus: ReviewGateStatus.APPROVED,
    asset: {
      id: 'asset-1',
      title: 'Jeddah Tower',
      status: AssetStatus.APPROVED,
    },
    partner: {
      id: 'partner-1',
      user: { id: 'partner-user-1' },
    },
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();

    mockTxManager = {
      create: jest.fn((_entity, data) => ({ id: 'tok-1', ...data })),
      save: jest.fn(async (entityOrObj, maybeObj) => {
        const payload = maybeObj !== undefined ? maybeObj : entityOrObj;
        return { id: payload.id || 'saved-1', ...payload };
      }),
    };

    mockTokenRepo = {};
    mockAssetRepo = {};

    mockProductRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(mockTxManager)),
      },
    };

    mockBlockchainService = {
      deployAssetContract: jest.fn().mockResolvedValue({
        tokenAddress,
        treasuryAddress,
        governanceAddress,
      }),
      ensureWalletWhitelisted: jest.fn().mockResolvedValue(undefined),
    };

    mockConfigService = {
      get: jest.fn((key: string) =>
        key === 'COMPLIANCE_CONTRACT_ADDRESS' ? registryAddress : undefined,
      ),
    };

    mockOracleService = {
      syncAssetPriceToOracle: jest.fn().mockResolvedValue(undefined),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new TokenizationService(
      mockTokenRepo,
      mockAssetRepo,
      mockProductRepo,
      mockBlockchainService,
      mockConfigService,
      mockOracleService,
      mockNotificationOrchestrator,
    );

    jest.spyOn(service as any, 'delay').mockResolvedValue(undefined);
  });

  describe('tokenizeProduct validation & compliance gates', () => {
    it('throws NotFoundException when investment product does not exist', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.tokenizeProduct('missing-prod', {} as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when product is already tokenized', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({ tokenAddress }),
      );

      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(/already tokenized/);
    });

    it('enforces asset approval, legal review approval, and Shariah review approval', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({
          asset: {
            id: 'asset-1',
            title: 'Jeddah Tower',
            status: AssetStatus.PENDING_REVIEW,
          },
        }),
      );
      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(/Physical asset must be APPROVED/);

      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({
          legalReviewStatus: ReviewGateStatus.PENDING,
        }),
      );
      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(/Legal review must be APPROVED/);

      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({
          shariahReviewStatus: ReviewGateStatus.PENDING,
        }),
      );
      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(/Islamic finance \(Shariah\) review must be APPROVED/);
    });

    it('throws InternalServerErrorException when COMPLIANCE_CONTRACT_ADDRESS is missing', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(buildApprovedProduct());
      mockConfigService.get.mockReturnValueOnce(undefined);

      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(InternalServerErrorException);
    });

    it('throws BadRequestException for non-positive share count or share price', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({ tokenSupply: 0 }),
      );
      await expect(
        service.tokenizeProduct('prod-1', { totalShares: 0 } as any),
      ).rejects.toThrow(/Total shares \/ tokenSupply/);

      mockProductRepo.findOne.mockResolvedValueOnce(
        buildApprovedProduct({ unitPrice: 0, targetRaise: 0 }),
      );
      await expect(
        service.tokenizeProduct('prod-1', {
          totalShares: 100,
          sharePrice: 0,
        } as any),
      ).rejects.toThrow(/Share price \/ unitPrice/);
    });
  });

  describe('tokenizeProduct deployment, persistence, oracle sync, and notifications', () => {
    it('throws InternalServerErrorException when treasury whitelisting fails', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(buildApprovedProduct());
      mockBlockchainService.ensureWalletWhitelisted.mockRejectedValueOnce(
        new Error('Registry revert'),
      );

      await expect(
        service.tokenizeProduct('prod-1', {} as any),
      ).rejects.toThrow(
        /Vault compliance whitelisting failed: Registry revert/,
      );
    });

    it('deploys contract pod, whitelists treasury, persists token & product, syncs oracle, and notifies partner', async () => {
      mockProductRepo.findOne.mockResolvedValueOnce(buildApprovedProduct());

      const result = await service.tokenizeProduct('prod-1', {
        totalShares: 500,
        sharePrice: 200,
      } as any);

      const expectedWei = (500n * 10n ** 18n).toString();
      expect(mockBlockchainService.deployAssetContract).toHaveBeenCalledWith(
        'Jeddah Tower Tranche A',
        'JTTA',
        expectedWei,
        'ipfs://QmTestHash',
        registryAddress,
        'asset-1',
      );
      expect(
        mockBlockchainService.ensureWalletWhitelisted,
      ).toHaveBeenCalledWith(treasuryAddress);
      expect(mockOracleService.syncAssetPriceToOracle).toHaveBeenCalledWith(
        'asset-1',
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'product.tokenized',
        expect.objectContaining({
          productId: 'prod-1',
          assetId: 'asset-1',
          tokenAddress,
        }),
      );
      expect(result).toEqual({
        success: true,
        productId: 'prod-1',
        assetId: 'asset-1',
        tokenAddress,
        treasuryAddress,
        governanceAddress,
        offeringStatus: OfferingStatus.ACTIVE,
        message:
          'Tokenization complete. Pod deployed, vault atomically funded, and Oracle synced.',
      });
    });
  });

  describe('tokenizeAsset', () => {
    it('throws BadRequestException when asset has no linked products', async () => {
      mockProductRepo.find.mockResolvedValueOnce([]);

      await expect(
        service.tokenizeAsset('asset-empty', {} as any),
      ).rejects.toThrow(/structured InvestmentProduct tranche/);
    });

    it('selects first untokenized product and delegates to tokenizeProduct', async () => {
      const untokenized = buildApprovedProduct({
        id: 'prod-2',
        tokenAddress: null,
      });
      mockProductRepo.find.mockResolvedValueOnce([
        buildApprovedProduct({ id: 'prod-1', tokenAddress }),
        untokenized,
      ]);
      mockProductRepo.findOne.mockResolvedValueOnce(untokenized);

      const result = await service.tokenizeAsset('asset-1', {} as any);

      expect(mockProductRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'prod-2' },
        relations: ['asset', 'partner', 'partner.user'],
      });
      expect(result.productId).toBe('prod-2');
      expect(result.success).toBe(true);
    });
  });
});
