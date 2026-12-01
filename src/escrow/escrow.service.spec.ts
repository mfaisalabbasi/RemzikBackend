import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./escrow.entity', () => ({
  Escrow: class Escrow {},
}));

jest.mock('./enums/escrow-status.enum', () => ({
  EscrowStatus: {
    LOCKED: 'LOCKED',
    RELEASED: 'RELEASED',
    DISPUTED: 'DISPUTED',
    REFUNDED: 'REFUNDED',
    FROZEN: 'FROZEN',
  },
}));

jest.mock('src/wallet/wallet.service', () => ({
  WalletService: class WalletService {},
}));

jest.mock('src/ledger/ledger.service', () => ({
  LedgerService: class LedgerService {},
}));

jest.mock('src/ledger/enums/ledger-type.enum', () => ({
  LedgerType: {
    ESCROW_LOCK: 'ESCROW_LOCK',
    ESCROW_RELEASE: 'ESCROW_RELEASE',
    REFUND: 'REFUND',
  },
}));

jest.mock('src/ledger/enums/ledger-source.enum', () => ({
  LedgerSource: {
    SECONDARY_MARKET_TRADE: 'SECONDARY_MARKET_TRADE',
  },
}));

jest.mock('src/audit/audit.service', () => ({
  AuditService: class AuditService {},
}));

jest.mock('src/audit/enums/audit-action.enum', () => ({
  AdminAction: {
    ESCROW_LOCKED: 'ESCROW_LOCKED',
    ESCROW_RELEASED: 'ESCROW_RELEASED',
  },
}));

import { EscrowService } from './escrow.service';
import { EscrowStatus } from './enums/escrow-status.enum';
import { LedgerType } from 'src/ledger/enums/ledger-type.enum';
import { LedgerSource } from 'src/ledger/enums/ledger-source.enum';
import { AdminAction } from 'src/audit/enums/audit-action.enum';

describe('EscrowService', () => {
  let service: EscrowService;
  let mockEscrowRepo: any;
  let mockWalletService: any;
  let mockLedgerService: any;
  let mockAuditService: any;
  let mockDataSource: any;
  let mockManager: any;

  beforeEach(() => {
    mockEscrowRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (e) => e),
      createQueryBuilder: jest.fn(),
    };

    mockManager = {
      create: jest.fn((_entity, data) => ({ id: 'esc-1', ...data })),
      save: jest.fn(async (obj) => ({ id: 'esc-1', ...obj })),
      getRepository: jest.fn(() => mockEscrowRepo),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    mockWalletService = {
      lockFunds: jest.fn().mockResolvedValue(undefined),
      transferLockedToAvailable: jest.fn().mockResolvedValue(undefined),
      unlockFunds: jest.fn().mockResolvedValue(undefined),
    };

    mockLedgerService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    service = new EscrowService(
      mockEscrowRepo,
      mockWalletService,
      mockLedgerService,
      mockAuditService,
      mockDataSource,
    );
  });

  describe('createEscrow', () => {
    it('locks buyer funds, records negative ESCROW_LOCK ledger entry, saves LOCKED escrow, and logs audit', async () => {
      const saved = await service.createEscrow({
        tradeId: 'trade-1',
        buyerId: 'buyer-1',
        sellerId: 'seller-1',
        amount: 2500,
        lockDays: 2,
      });

      expect(saved.status).toBe(EscrowStatus.LOCKED);
      expect(mockWalletService.lockFunds).toHaveBeenCalledWith(
        'buyer-1',
        2500,
        mockManager,
      );
      expect(mockLedgerService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'buyer-1',
          amount: -2500,
          type: LedgerType.ESCROW_LOCK,
          source: LedgerSource.SECONDARY_MARKET_TRADE,
          reference: 'trade-1',
        }),
        mockManager,
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          targetId: 'esc-1',
          action: AdminAction.ESCROW_LOCKED,
        }),
        mockManager,
      );
    });
  });

  describe('releaseEscrow', () => {
    it('throws NotFoundException when escrow does not exist', async () => {
      mockEscrowRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.releaseEscrow('missing-esc')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException when escrow is not in LOCKED status', async () => {
      mockEscrowRepo.findOne.mockResolvedValueOnce({
        id: 'esc-1',
        status: EscrowStatus.RELEASED,
      });

      await expect(service.releaseEscrow('esc-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('marks escrow RELEASED, transfers locked funds to seller, records ledger credit, and logs audit', async () => {
      const escrow: any = {
        id: 'esc-1',
        tradeId: 'trade-1',
        buyerId: 'buyer-1',
        sellerId: 'seller-1',
        amount: 2500,
        status: EscrowStatus.LOCKED,
      };
      mockEscrowRepo.findOne.mockResolvedValueOnce(escrow);

      const res = await service.releaseEscrow('esc-1');

      expect(res.status).toBe(EscrowStatus.RELEASED);
      expect(mockWalletService.transferLockedToAvailable).toHaveBeenCalledWith(
        'buyer-1',
        'seller-1',
        2500,
        mockManager,
      );
      expect(mockLedgerService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'seller-1',
          amount: 2500,
          type: LedgerType.ESCROW_RELEASE,
          reference: 'trade-1',
        }),
        mockManager,
      );
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: 'SYSTEM',
          action: AdminAction.ESCROW_RELEASED,
        }),
        mockManager,
      );
    });
  });

  describe('disputeEscrow, releaseEscrowByTradeId, refundEscrowByTradeId, freezeEscrow', () => {
    it('transitions escrow to DISPUTED on disputeEscrow', async () => {
      const escrow: any = {
        id: 'esc-1',
        tradeId: 'trade-1',
        status: EscrowStatus.LOCKED,
      };
      mockEscrowRepo.findOne.mockResolvedValueOnce(escrow);

      const res = await service.disputeEscrow('trade-1');
      expect(res.status).toBe(EscrowStatus.DISPUTED);
      expect(mockEscrowRepo.save).toHaveBeenCalledWith(escrow);
    });

    it('allows releaseEscrowByTradeId from DISPUTED state', async () => {
      const escrow: any = {
        id: 'esc-1',
        tradeId: 'trade-1',
        buyerId: 'buyer-1',
        sellerId: 'seller-1',
        amount: 1200,
        status: EscrowStatus.DISPUTED,
      };
      mockEscrowRepo.findOne.mockResolvedValueOnce(escrow);

      const res = await service.releaseEscrowByTradeId('trade-1');
      expect(res.status).toBe(EscrowStatus.RELEASED);
      expect(mockWalletService.transferLockedToAvailable).toHaveBeenCalledWith(
        'buyer-1',
        'seller-1',
        1200,
        mockManager,
      );
    });

    it('refunds buyer funds and records REFUND ledger entry on refundEscrowByTradeId', async () => {
      const escrow: any = {
        id: 'esc-1',
        tradeId: 'trade-1',
        buyerId: 'buyer-1',
        sellerId: 'seller-1',
        amount: 1200,
        status: EscrowStatus.DISPUTED,
      };
      mockEscrowRepo.findOne.mockResolvedValueOnce(escrow);

      const res = await service.refundEscrowByTradeId('trade-1');
      expect(res.status).toBe(EscrowStatus.REFUNDED);
      expect(mockWalletService.unlockFunds).toHaveBeenCalledWith(
        'buyer-1',
        1200,
        mockManager,
      );
      expect(mockLedgerService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'buyer-1',
          amount: 1200,
          type: LedgerType.REFUND,
          reference: 'trade-1',
        }),
        mockManager,
      );
    });

    it('sets escrow to FROZEN and logs compliance audit on freezeEscrow', async () => {
      const escrow: any = {
        id: 'esc-1',
        tradeId: 'trade-1',
        status: EscrowStatus.LOCKED,
      };
      mockEscrowRepo.findOne.mockResolvedValueOnce(escrow);

      const res = await service.freezeEscrow('trade-1');
      expect(res.status).toBe(EscrowStatus.FROZEN);
      expect(mockAuditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: 'SYSTEM_COMPLIANCE',
          action: AdminAction.ESCROW_LOCKED,
        }),
        mockManager,
      );
    });
  });
});
