import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('../ledger/ledger.service', () => ({
  LedgerService: class LedgerService {},
}));

jest.mock('../ledger/enums/ledger-source.enum', () => ({
  LedgerSource: {
    WALLET_DEPOSIT: 'WALLET_DEPOSIT',
    SECONDARY_MARKET_TRADE: 'SECONDARY_MARKET_TRADE',
    DISTRIBUTION: 'DISTRIBUTION',
  },
}));

jest.mock('../ledger/enums/ledger-type.enum', () => ({
  LedgerType: {
    CREDIT: 'CREDIT',
    DEBIT: 'DEBIT',
  },
}));

jest.mock('./wallet.entity', () => ({
  Wallet: class Wallet {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { WalletService } from './wallet.service';
import { LedgerSource } from '../ledger/enums/ledger-source.enum';
import { LedgerType } from '../ledger/enums/ledger-type.enum';
import { Wallet } from './wallet.entity';

describe('WalletService', () => {
  let service: WalletService;
  let mockLedgerService: any;
  let mockWalletRepo: any;
  let mockNotificationOrchestrator: any;
  let mockUpdateQb: any;
  let mockTxWalletRepo: any;
  let mockTxUpdateQb: any;
  let mockTxSelectQb: any;
  let mockManager: any;

  beforeEach(() => {
    jest.clearAllMocks();

    mockUpdateQb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockTxUpdateQb = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockTxSelectQb = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };

    mockTxWalletRepo = {
      createQueryBuilder: jest.fn((alias?: string) =>
        alias ? mockTxSelectQb : mockTxUpdateQb,
      ),
      findOne: jest.fn(),
      create: jest.fn((d) => ({ id: 'w-tx-1', ...d })),
      save: jest.fn(async (w) => ({ id: w.id || 'w-tx-1', ...w })),
    };

    mockManager = {
      getRepository: jest.fn(() => mockTxWalletRepo),
      decrement: jest.fn().mockResolvedValue({ affected: 1 }),
      increment: jest.fn().mockResolvedValue({ affected: 1 }),
      save: jest.fn(async (w) => w),
    };

    mockWalletRepo = {
      findOne: jest.fn(),
      create: jest.fn((d) => ({ id: 'w-1', ...d })),
      save: jest.fn(async (w) => ({ id: w.id || 'w-1', ...w })),
      createQueryBuilder: jest.fn(() => mockUpdateQb),
      manager: {
        transaction: jest.fn(async (cb: any) => cb(mockManager)),
      },
    };

    mockLedgerService = {
      createEntry: jest.fn(async (...args) => ({
        id: 'led-1',
        userId: args[0],
        amount: args[1],
        type: args[2],
        source: args[3],
        note: args[4],
      })),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new WalletService(
      mockLedgerService,
      mockWalletRepo,
      mockNotificationOrchestrator,
    );
  });

  describe('getWallet, getBalance, and getOrCreateWallet', () => {
    it('computes wallet balances accurately in getWallet and getBalance', async () => {
      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 2500,
        lockedBalance: 500,
        pendingBalance: 200,
        totalEarned: 1200,
      });

      const dto = await service.getWallet('u-1');
      expect(dto).toEqual({
        availableBalance: 2500,
        lockedBalance: 500,
        pendingPayout: 200,
        totalEarned: 1200,
        balance: 3000,
      });

      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 2500,
      });
      await expect(service.getBalance('u-1')).resolves.toBe(2500);
    });

    it('creates a new wallet when none exists and throws NotFoundException if pessimistic lock query returns null', async () => {
      mockWalletRepo.findOne.mockResolvedValueOnce(null);
      const created = await service.getOrCreateWallet('u-new');
      expect(created).toEqual(
        expect.objectContaining({
          userId: 'u-new',
          availableBalance: 0,
          lockedBalance: 0,
          pendingBalance: 0,
          totalEarned: 0,
        }),
      );
      expect(mockWalletRepo.save).toHaveBeenCalledTimes(1);

      mockTxSelectQb.getOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      await expect(
        service.getOrCreateWallet('u-fail', mockManager),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('topUpDummy, debitAvailable, lockFunds, unlockFunds, and debitLocked', () => {
    it('credits available funds, creates WALLET_DEPOSIT ledger entry, and sends wallet.topup notification', async () => {
      const entry = await service.topUpDummy('u-1', 1000);

      expect(mockWalletRepo.manager.transaction).toHaveBeenCalledTimes(1);
      expect(mockLedgerService.createEntry).toHaveBeenCalledWith(
        'u-1',
        1000,
        LedgerType.CREDIT,
        LedgerSource.WALLET_DEPOSIT,
        'Demo Funds Top-up',
        mockManager,
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'wallet.topup',
        expect.objectContaining({ amount: 1000 }),
      );
      expect(entry.id).toBe('led-1');
    });

    it('rejects debitAvailable or debitLocked when funds are insufficient', async () => {
      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 100,
      });
      await expect(service.debitAvailable('u-1', 250)).rejects.toThrow(
        /Insufficient available balance/,
      );

      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        pendingBalance: 50,
      });
      await expect(service.debitLocked('u-1', 100)).rejects.toThrow(
        /Insufficient pending\/locked funds/,
      );
    });

    it('locks and unlocks available/locked balances cleanly', async () => {
      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 800,
      });

      await service.lockFunds('u-1', 300);
      expect(mockUpdateQb.update).toHaveBeenCalledWith(Wallet);
      expect(mockUpdateQb.execute).toHaveBeenCalledTimes(2);

      await service.unlockFunds('u-1', 300);
      expect(mockUpdateQb.execute).toHaveBeenCalledTimes(3);
    });
  });

  describe('requestPayout, finalizePayout, transfer, transferLockedToAvailable, and refund', () => {
    it('requests payout and sends wallet.payout_requested notification', async () => {
      mockWalletRepo.findOne.mockResolvedValueOnce({
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 1500,
      });

      await service.requestPayout('u-1', 400);

      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'wallet.payout_requested',
        expect.objectContaining({ amount: 400 }),
      );
    });

    it('finalizes payout for both success and failure with matching notifications', async () => {
      await service.finalizePayout('u-1', 400, true);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'wallet.payout_completed',
        expect.objectContaining({ amount: 400 }),
      );

      await service.finalizePayout('u-1', 400, false);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'wallet.payout_failed',
        expect.objectContaining({ amount: 400 }),
      );
    });

    it('transfers funds between users and creates DEBIT + CREDIT ledger entries', async () => {
      mockTxSelectQb.getOne.mockResolvedValueOnce({
        id: 'w-from',
        userId: 'u-from',
        availableBalance: 1000,
      });

      await service.transfer(
        'u-from',
        'u-to',
        250,
        LedgerSource.SECONDARY_MARKET_TRADE,
        'Trade transfer',
        mockManager,
      );

      expect(mockLedgerService.createEntry).toHaveBeenNthCalledWith(
        1,
        'u-from',
        250,
        LedgerType.DEBIT,
        LedgerSource.SECONDARY_MARKET_TRADE,
        'Trade transfer',
        mockManager,
      );
      expect(mockLedgerService.createEntry).toHaveBeenNthCalledWith(
        2,
        'u-to',
        250,
        LedgerType.CREDIT,
        LedgerSource.SECONDARY_MARKET_TRADE,
        'Trade transfer',
        mockManager,
      );
    });

    it('transfers locked funds to seller available balance and validates buyer locked balance', async () => {
      mockTxSelectQb.getOne.mockResolvedValueOnce({
        id: 'w-buyer',
        userId: 'buyer-1',
        lockedBalance: 500,
      });

      await service.transferLockedToAvailable(
        'buyer-1',
        'seller-1',
        500,
        mockManager,
      );
      expect(mockManager.decrement).toHaveBeenCalledWith(
        Wallet,
        { userId: 'buyer-1' },
        'lockedBalance',
        500,
      );
      expect(mockManager.increment).toHaveBeenCalledWith(
        Wallet,
        { userId: 'seller-1' },
        'availableBalance',
        500,
      );

      mockTxSelectQb.getOne.mockResolvedValueOnce({
        id: 'w-buyer',
        userId: 'buyer-1',
        lockedBalance: -1,
      });
      await expect(
        service.transferLockedToAvailable(
          'buyer-1',
          'seller-1',
          500,
          mockManager,
        ),
      ).rejects.toThrow(/Insufficient escrowed funds/);
    });

    it('refunds amount into availableBalance and saves wallet', async () => {
      const walletObj: any = {
        id: 'w-1',
        userId: 'u-1',
        availableBalance: 200,
      };
      mockTxSelectQb.getOne.mockResolvedValueOnce(walletObj);

      await service.refund('u-1', 150, mockManager);

      expect(walletObj.availableBalance).toBe(350);
      expect(mockManager.save).toHaveBeenCalledWith(walletObj);
    });
  });
});
