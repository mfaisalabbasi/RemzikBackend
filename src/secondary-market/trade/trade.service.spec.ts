import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

jest.mock('./trade.entity', () => ({
  Trade: class Trade {},
  SettlementMode: {
    OFF_CHAIN: 'OFF_CHAIN',
    ON_CHAIN: 'ON_CHAIN',
  },
}));

jest.mock('./enums/trade-status.enum', () => ({
  TradeStatus: {
    PENDING: 'PENDING',
    LOCKED: 'LOCKED',
    COMPLETED: 'COMPLETED',
    CANCELLED: 'CANCELLED',
  },
}));

jest.mock('./trade-lock.service', () => ({
  TradeLockService: class TradeLockService {},
}));

jest.mock('src/ownership/ownership.service', () => ({
  OwnershipService: class OwnershipService {},
}));

jest.mock('src/wallet/wallet.service', () => ({
  WalletService: class WalletService {},
}));

jest.mock('../listing/enums/listing-status.enum', () => ({
  ListingStatus: {
    PENDING: 'PENDING',
    ACTIVE: 'ACTIVE',
    SOLD: 'SOLD',
  },
}));

jest.mock('src/investor/investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));

jest.mock('src/asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('src/asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('src/audit/audit.service', () => ({
  AuditService: class AuditService {},
}));

jest.mock('src/audit/enums/audit-action.enum', () => ({
  AdminAction: {
    TRADE_COMPLETED: 'TRADE_COMPLETED',
  },
}));

jest.mock('src/escrow/escrow.service', () => ({
  EscrowService: class EscrowService {},
}));

jest.mock('src/escrow/escrow.entity', () => ({
  Escrow: class Escrow {},
}));

jest.mock('../listing/listing.entity', () => ({
  SecondaryMarketListing: class SecondaryMarketListing {},
}));

jest.mock('src/blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { TradeService } from './trade.service';
import { SettlementMode } from './trade.entity';
import { TradeStatus } from './enums/trade-status.enum';
import { ListingStatus } from '../listing/enums/listing-status.enum';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { SecondaryMarketListing } from '../listing/listing.entity';

describe('TradeService', () => {
  let service: TradeService;
  let mockTradeRepo: any;
  let mockOwnershipService: any;
  let mockWalletService: any;
  let mockTradeLockService: any;
  let mockAuditService: any;
  let mockEscrowService: any;
  let mockBlockchainService: any;
  let mockConfigService: any;
  let mockNotificationOrchestrator: any;
  let mockTxManager: any;
  let mockListingQb: any;
  let mockListingTxRepo: any;
  let mockProvider: any;

  const buyerWallet = '0x1111111111111111111111111111111111111111';
  const sellerWallet = '0x2222222222222222222222222222222222222222';
  const rwaToken = '0x4444444444444444444444444444444444444444';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    jest.clearAllMocks();

    mockListingQb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };

    mockListingTxRepo = {
      createQueryBuilder: jest.fn(() => mockListingQb),
    };

    mockTxManager = {
      getRepository: jest.fn(() => mockListingTxRepo),
      findOne: jest.fn(),
      create: jest.fn((_entity, data) => ({ ...data })),
      save: jest.fn(async (arg1, arg2) => {
        const target = arg2 !== undefined ? arg2 : arg1;
        return { id: target?.id || 'tr-saved-1', ...target };
      }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockTradeRepo = {
      create: jest.fn((d) => ({ id: 'tr-1', ...d })),
      save: jest.fn(async (t) => ({ id: t.id || 'tr-1', ...t })),
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(mockTxManager)),
      },
    };

    mockOwnershipService = {
      getUserUnitsForAsset: jest.fn().mockResolvedValue(20),
      getInvestorByUserId: jest.fn(),
      removeUnits: jest.fn().mockResolvedValue(undefined),
      addUnits: jest.fn().mockResolvedValue(undefined),
    };

    mockWalletService = {
      getBalance: jest.fn().mockResolvedValue(5000),
      creditAvailable: jest.fn().mockResolvedValue(undefined),
    };

    mockTradeLockService = {
      lock: jest.fn(() => true),
      unlock: jest.fn(),
    };

    mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    mockEscrowService = {
      createEscrow: jest.fn().mockResolvedValue({ id: 'esc-1' }),
      releaseEscrow: jest.fn().mockResolvedValue({ id: 'esc-1' }),
    };

    mockProvider = {
      getTransactionReceipt: jest.fn(),
    };

    mockBlockchainService = {
      getProvider: jest.fn(() => mockProvider),
      getPriceBand: jest.fn().mockResolvedValue({
        min: 90_000_000_000_000_000_000n,
        max: 110_000_000_000_000_000_000n,
      }),
      getMarketplaceAddress: jest.fn(
        () => '0x3333333333333333333333333333333333333333',
      ),
      getAllowance: jest.fn().mockResolvedValue(10_000_000n),
      settleTrade: jest.fn().mockResolvedValue({ hash: txHash }),
    };

    mockConfigService = {
      get: jest.fn((key: string) =>
        key === 'NEXT_PUBLIC_STABLECOIN_ADDRESS'
          ? '0x9999999999999999999999999999999999999999'
          : undefined,
      ),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new TradeService(
      mockTradeRepo,
      mockOwnershipService,
      mockWalletService,
      mockTradeLockService,
      mockAuditService,
      mockEscrowService,
      mockBlockchainService,
      mockConfigService,
      mockNotificationOrchestrator,
    );
  });

  describe('createTrade', () => {
    it('throws BadRequestException when seller owns fewer units than requested', async () => {
      mockOwnershipService.getUserUnitsForAsset.mockResolvedValueOnce(3);
      const seller: any = { id: 'seller-prof', user: { id: 'seller-user' } };

      await expect(
        service.createTrade(seller, {
          assetId: 'asset-1',
          units: 5,
          pricePerUnit: 100,
        } as any),
      ).rejects.toThrow(/Insufficient units/);
    });

    it('creates and saves a PENDING OFF_CHAIN trade with calculated totalPrice', async () => {
      mockOwnershipService.getUserUnitsForAsset.mockResolvedValueOnce(25);
      const seller: any = { id: 'seller-prof', user: { id: 'seller-user' } };

      const saved = await service.createTrade(seller, {
        assetId: 'asset-1',
        productId: 'prod-1',
        units: 4,
        pricePerUnit: 150,
      } as any);

      expect(saved.totalPrice).toBe(600);
      expect(saved.status).toBe(TradeStatus.PENDING);
      expect(saved.settlementMode).toBe(SettlementMode.OFF_CHAIN);
      expect(mockTradeRepo.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('createTradeIntent & submitOnChainTransaction', () => {
    it('throws BadRequestException when listing lock cannot be acquired', async () => {
      mockTradeLockService.lock.mockReturnValueOnce(false);
      const buyer: any = {
        id: 'buyer-prof',
        user: { id: 'buyer-user', walletAddress: buyerWallet },
      };

      await expect(
        service.createTradeIntent('lst-1', buyer, 'ON_CHAIN'),
      ).rejects.toThrow(/Transaction in progress/);
      expect(mockTradeLockService.lock).toHaveBeenCalledWith('lst-1');
    });

    it('creates PENDING trade intent, sets listing to PENDING, notifies buyer & seller, and unlocks', async () => {
      mockListingQb.getOne.mockResolvedValueOnce({
        id: 'lst-1',
        sellerId: 'seller-user',
        assetId: 'asset-1',
        productId: 'prod-1',
        tokenAddress: rwaToken,
        unitsForSale: 5,
        pricePerUnit: 100,
        status: ListingStatus.ACTIVE,
      });
      mockTxManager.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        products: [
          { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
        ],
      });
      mockOwnershipService.getInvestorByUserId.mockResolvedValueOnce({
        id: 'seller-prof',
        user: { id: 'seller-user', walletAddress: sellerWallet },
      });

      const buyer: any = {
        id: 'buyer-prof',
        user: { id: 'buyer-user', walletAddress: buyerWallet },
      };

      const res = await service.createTradeIntent('lst-1', buyer, 'ON_CHAIN');

      expect(res).toEqual(
        expect.objectContaining({
          success: true,
          tradeId: 'tr-saved-1',
          productId: 'prod-1',
          tokenAddress: rwaToken,
          status: TradeStatus.PENDING,
          settlementMode: SettlementMode.ON_CHAIN,
          listingId: 'lst-1',
          totalPrice: 500,
          sellerUserId: 'seller-user',
        }),
      );
      expect(mockTxManager.save).toHaveBeenCalledWith(
        SecondaryMarketListing,
        expect.objectContaining({ id: 'lst-1', status: ListingStatus.PENDING }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'buyer-user',
        'trade.intent_created',
        expect.any(Object),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'seller-user',
        'trade.intent_created',
        expect.any(Object),
      );
      expect(mockTradeLockService.unlock).toHaveBeenCalledWith('lst-1');
    });

    it('validates txHash format, buyer ownership, and conflicting hashes in submitOnChainTransaction', async () => {
      await expect(
        service.submitOnChainTransaction('buyer-user', 'tr-1', '0x123'),
      ).rejects.toThrow(/Invalid transaction hash/);

      mockTradeRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        service.submitOnChainTransaction('buyer-user', 'missing', txHash),
      ).rejects.toThrow(NotFoundException);

      mockTradeRepo.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        status: TradeStatus.PENDING,
        buyer: { user: { id: 'other-user' } },
      });
      await expect(
        service.submitOnChainTransaction('buyer-user', 'tr-1', txHash),
      ).rejects.toThrow(ForbiddenException);

      mockTradeRepo.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        status: TradeStatus.PENDING,
        buyer: { user: { id: 'buyer-user' } },
      });
      mockTxManager.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        txHash:
          '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      });
      await expect(
        service.submitOnChainTransaction('buyer-user', 'tr-1', txHash),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('verifyOnChainTrade, executeTrade, syncOnChainTrade, and settleTrade', () => {
    it('rejects unmined or reverted receipts in verifyOnChainTrade', async () => {
      mockTradeRepo.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        status: TradeStatus.PENDING,
        buyer: { user: { id: 'buyer-user' } },
        seller: { user: { id: 'seller-user' } },
        asset: { id: 'asset-1', products: [] },
      });
      mockProvider.getTransactionReceipt.mockResolvedValueOnce(null);

      await expect(service.verifyOnChainTrade('tr-1', txHash)).rejects.toThrow(
        /Transaction not mined yet/,
      );

      mockTradeRepo.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        status: TradeStatus.PENDING,
        buyer: { user: { id: 'buyer-user' } },
        seller: { user: { id: 'seller-user' } },
        asset: { id: 'asset-1', products: [] },
      });
      mockProvider.getTransactionReceipt.mockResolvedValueOnce({ status: 0 });

      await expect(service.verifyOnChainTrade('tr-1', txHash)).rejects.toThrow(
        /On-chain trade transaction reverted/,
      );
    });

    it('transfers ownership units, marks trade COMPLETED & listing SOLD, logs audit, and notifies both parties', async () => {
      const tradeObj: any = {
        id: 'tr-1',
        listingId: 'lst-1',
        productId: 'prod-1',
        units: 5,
        status: TradeStatus.PENDING,
        buyer: { id: 'buyer-prof', user: { id: 'buyer-user' } },
        seller: { id: 'seller-prof', user: { id: 'seller-user' } },
        asset: { id: 'asset-1', title: 'Jeddah Tower', products: [] },
      };
      mockTradeRepo.findOne.mockResolvedValueOnce(tradeObj);
      mockProvider.getTransactionReceipt.mockResolvedValueOnce({ status: 1 });
      mockTxManager.findOne.mockResolvedValueOnce({ ...tradeObj });

      const res = await service.verifyOnChainTrade('tr-1', txHash);

      expect(res).toEqual({
        success: true,
        tradeId: 'tr-1',
        productId: 'prod-1',
        status: TradeStatus.COMPLETED,
        txHash,
      });
      expect(mockOwnershipService.removeUnits).toHaveBeenCalledWith(
        'seller-prof',
        'asset-1',
        5,
        mockTxManager,
        'prod-1',
      );
      expect(mockOwnershipService.addUnits).toHaveBeenCalledWith(
        tradeObj.buyer,
        'asset-1',
        5,
        mockTxManager,
        'prod-1',
      );
      expect(mockTxManager.update).toHaveBeenCalledWith(
        SecondaryMarketListing,
        { id: 'lst-1' },
        { status: ListingStatus.SOLD },
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: 'buyer-user',
          targetId: 'tr-1',
          action: AdminAction.TRADE_COMPLETED,
        }),
        mockTxManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledTimes(
        2,
      );
    });

    it('locks escrow and marks trade LOCKED for OFF_CHAIN executeTrade when price band and balance pass', async () => {
      mockListingQb.getOne.mockResolvedValueOnce({
        id: 'lst-1',
        sellerId: 'seller-user',
        assetId: 'asset-1',
        productId: 'prod-1',
        tokenAddress: rwaToken,
        unitsForSale: 2,
        pricePerUnit: 100,
        status: ListingStatus.ACTIVE,
      });
      mockTxManager.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        products: [
          { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
        ],
      });
      mockOwnershipService.getInvestorByUserId.mockResolvedValueOnce({
        id: 'seller-prof',
        user: { id: 'seller-user' },
      });
      mockWalletService.getBalance.mockResolvedValueOnce(1000);

      const buyer: any = {
        id: 'buyer-prof',
        user: { id: 'buyer-user', walletAddress: buyerWallet },
      };

      const saved = await service.executeTrade('lst-1', buyer, 'OFF_CHAIN');

      expect(saved.status).toBe(TradeStatus.LOCKED);
      expect(saved.settlementMode).toBe(SettlementMode.OFF_CHAIN);
      expect(mockEscrowService.createEscrow).toHaveBeenCalledWith(
        {
          tradeId: saved.id,
          buyerId: 'buyer-user',
          sellerId: 'seller-user',
          amount: 200,
          lockDays: 3,
        },
        mockTxManager,
      );
    });

    it('syncs on-chain trade, updates ownership & listing status, and notifies buyer', async () => {
      mockTxManager.findOne.mockResolvedValueOnce(null);
      mockListingQb.getOne.mockResolvedValueOnce({
        id: 'lst-1',
        sellerId: 'seller-user',
        assetId: 'asset-1',
        productId: 'prod-1',
        tokenAddress: rwaToken,
        unitsForSale: 4,
        pricePerUnit: 100,
      });
      mockTxManager.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        products: [
          { id: 'prod-1', tokenAddress: rwaToken, createdAt: new Date() },
        ],
      });
      mockOwnershipService.getInvestorByUserId.mockResolvedValueOnce({
        id: 'seller-prof',
        user: { id: 'seller-user' },
      });

      const buyer: any = {
        id: 'buyer-prof',
        user: { id: 'buyer-user', walletAddress: buyerWallet },
      };

      const synced = await service.syncOnChainTrade('lst-1', buyer, txHash);

      expect(synced.status).toBe(TradeStatus.COMPLETED);
      expect(synced.txHash).toBe(txHash);
      expect(mockOwnershipService.removeUnits).toHaveBeenCalledWith(
        'seller-prof',
        'asset-1',
        4,
        mockTxManager,
        'prod-1',
      );
      expect(mockOwnershipService.addUnits).toHaveBeenCalledWith(
        buyer,
        'asset-1',
        4,
        mockTxManager,
        'prod-1',
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'buyer-user',
        'trade.completed',
        expect.any(Object),
      );
    });

    it('releases escrow on settleTrade, transfers ownership, completes trade, and notifies buyer & seller', async () => {
      const lockedTrade: any = {
        id: 'tr-lock-1',
        listingId: 'lst-1',
        productId: 'prod-1',
        units: 3,
        totalPrice: 300,
        status: TradeStatus.LOCKED,
        buyer: {
          id: 'buyer-prof',
          user: { id: 'buyer-user', walletAddress: buyerWallet },
        },
        seller: {
          id: 'seller-prof',
          user: { id: 'seller-user', walletAddress: sellerWallet },
        },
        asset: { id: 'asset-1', title: 'Jeddah Tower', products: [] },
      };

      mockTradeRepo.findOne.mockResolvedValueOnce(lockedTrade);
      mockTxManager.findOne
        .mockResolvedValueOnce({ ...lockedTrade })
        .mockResolvedValueOnce({ id: 'esc-1' });

      const settled = await service.settleTrade('tr-lock-1', 'buyer-user');

      expect(mockBlockchainService.settleTrade).toHaveBeenCalledWith(
        'lst-1',
        sellerWallet,
        buyerWallet,
        '3',
      );
      expect(mockEscrowService.releaseEscrow).toHaveBeenCalledWith(
        'esc-1',
        mockTxManager,
      );
      expect(settled.status).toBe(TradeStatus.COMPLETED);
      expect(settled.txHash).toBe(txHash);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledTimes(
        2,
      );
    });

    it('checks authorization and existence in getLiveStatus', async () => {
      mockTradeRepo.findOne.mockResolvedValueOnce(null);
      await expect(service.getLiveStatus('missing', 'u-1')).rejects.toThrow(
        NotFoundException,
      );

      mockTradeRepo.findOne.mockResolvedValueOnce({
        id: 'tr-1',
        buyer: { user: { id: 'buyer-user' } },
        seller: { user: { id: 'seller-user' } },
      });
      await expect(
        service.getLiveStatus('tr-1', 'stranger-user'),
      ).rejects.toThrow(ForbiddenException);
    });
  });
});
