import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./dispute.entity', () => ({
  Dispute: class Dispute {},
}));

jest.mock('./dispute.enums', () => ({
  DisputeStatus: {
    OPEN: 'OPEN',
    FROZEN: 'FROZEN',
    RESOLVED_FAVOR_BUYER: 'RESOLVED_FAVOR_BUYER',
    RESOLVED_FAVOR_SELLER: 'RESOLVED_FAVOR_SELLER',
    REJECTED: 'REJECTED',
  },
  DisputeType: {
    TRADE: 'TRADE',
    SECONDARY_TRADE: 'SECONDARY_TRADE',
    OTHER: 'OTHER',
  },
}));

jest.mock('../escrow/escrow.service', () => ({
  EscrowService: class EscrowService {},
}));

jest.mock('src/audit/audit.service', () => ({
  AuditService: class AuditService {},
}));

jest.mock('src/audit/enums/audit-action.enum', () => ({
  AdminAction: {
    DISPUTE_OPENED: 'DISPUTE_OPENED',
    DISPUTE_RESOLVED: 'DISPUTE_RESOLVED',
  },
}));

jest.mock('../ownership/ownership.service', () => ({
  OwnershipService: class OwnershipService {},
}));

jest.mock('../secondary-market/trade/trade.entity', () => ({
  Trade: class Trade {},
}));

jest.mock('../blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('src/secondary-market/trade/enums/trade-status.enum', () => ({
  TradeStatus: {
    COMPLETED: 'COMPLETED',
    DISPUTED: 'DISPUTED',
  },
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { DisputeService } from './dispute.service';
import { DisputeStatus, DisputeType } from './dispute.enums';

describe('DisputeService', () => {
  let service: DisputeService;
  let mockDisputeRepo: any;
  let mockTradeRepo: any;
  let mockEscrowService: any;
  let mockAuditService: any;
  let mockDataSource: any;
  let mockOwnershipService: any;
  let mockBlockchainService: any;
  let mockNotificationOrchestrator: any;
  let mockManager: any;

  const sellerWallet = '0x3333333333333333333333333333333333333333';
  const buyerWallet = '0x4444444444444444444444444444444444444444';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockDisputeRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };

    mockTradeRepo = {
      findOne: jest.fn(),
    };

    mockManager = {
      findOne: jest.fn(),
      create: jest.fn((_entity, data) => ({ id: 'disp-100', ...data })),
      save: jest.fn(async (obj) => obj),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      getRepository: jest.fn(() => ({
        findOne: mockTradeRepo.findOne,
      })),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    mockEscrowService = {
      disputeEscrow: jest.fn().mockResolvedValue(undefined),
      refundEscrowByTradeId: jest.fn().mockResolvedValue(undefined),
      freezeEscrow: jest.fn().mockResolvedValue(undefined),
      releaseEscrowByTradeId: jest.fn().mockResolvedValue(undefined),
    };

    mockAuditService = {
      log: jest.fn().mockResolvedValue(undefined),
    };

    mockOwnershipService = {
      removeUnits: jest.fn().mockResolvedValue(undefined),
      addUnits: jest.fn().mockResolvedValue(undefined),
    };

    mockBlockchainService = {
      settleTrade: jest.fn().mockResolvedValue({
        hash: txHash,
        status: 1,
      }),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new DisputeService(
      mockDisputeRepo,
      mockTradeRepo,
      mockEscrowService,
      mockAuditService,
      mockDataSource,
      mockOwnershipService,
      mockBlockchainService,
      mockNotificationOrchestrator,
    );
  });

  describe('createDispute', () => {
    it('rejects duplicate disputes for the same referenceId', async () => {
      mockManager.findOne.mockResolvedValueOnce({
        id: 'existing-disp',
        status: DisputeStatus.OPEN,
      });

      await expect(
        service.createDispute('user-1', {
          referenceId: 'trade-1',
          type: DisputeType.TRADE,
          reason: 'Dup',
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('disputes escrow, marks trade DISPUTED, logs audit, and sends notification for TRADE disputes', async () => {
      mockManager.findOne.mockResolvedValueOnce(null);

      const created = await service.createDispute('user-1', {
        referenceId: 'trade-9',
        type: DisputeType.SECONDARY_TRADE,
        reason: 'Buyer did not receive tokens',
      } as any);

      expect(created.status).toBe(DisputeStatus.OPEN);
      expect(mockEscrowService.disputeEscrow).toHaveBeenCalledWith(
        'trade-9',
        mockManager,
      );
      expect(mockManager.update).toHaveBeenCalledWith(
        expect.anything(),
        'trade-9',
        { status: 'DISPUTED' },
      );
      expect(mockAuditService.log).toHaveBeenCalled();
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'dispute.created',
        expect.objectContaining({ referenceId: 'trade-9' }),
      );
    });
  });

  describe('resolveDispute', () => {
    it('throws NotFoundException when dispute does not exist', async () => {
      mockDisputeRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.resolveDispute('missing-id', 'admin-1', {
          status: DisputeStatus.REJECTED,
          adminNote: 'Invalid',
        } as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when dispute is already in a terminal state', async () => {
      mockDisputeRepo.findOne.mockResolvedValueOnce({
        id: 'disp-1',
        status: DisputeStatus.RESOLVED_FAVOR_BUYER,
      });

      await expect(
        service.resolveDispute('disp-1', 'admin-1', {
          status: DisputeStatus.RESOLVED_FAVOR_SELLER,
          adminNote: 'Retry',
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it('settles on-chain trade, releases escrow, transfers ownership units, and marks trade COMPLETED when resolved in favor of seller', async () => {
      const dispute: any = {
        id: 'disp-1',
        userId: 'buyer-user-1',
        referenceId: 'trade-1',
        type: DisputeType.TRADE,
        status: DisputeStatus.OPEN,
      };
      const trade: any = {
        id: 'trade-1',
        listingId: 'lst-42',
        units: 25,
        seller: { id: 'seller-prof-1', user: { walletAddress: sellerWallet } },
        buyer: { id: 'buyer-prof-1', user: { walletAddress: buyerWallet } },
        asset: { id: 'asset-1' },
      };

      mockDisputeRepo.findOne.mockResolvedValueOnce(dispute);
      mockTradeRepo.findOne
        .mockResolvedValueOnce(trade)
        .mockResolvedValueOnce(trade);

      const resolved = await service.resolveDispute('disp-1', 'admin-1', {
        status: DisputeStatus.RESOLVED_FAVOR_SELLER,
        adminNote: 'Seller fulfilled obligations',
      } as any);

      expect(mockBlockchainService.settleTrade).toHaveBeenCalledWith(
        'lst-42',
        sellerWallet,
        buyerWallet,
        '25',
      );
      expect(mockEscrowService.releaseEscrowByTradeId).toHaveBeenCalledWith(
        'trade-1',
        mockManager,
      );
      expect(mockOwnershipService.removeUnits).toHaveBeenCalledWith(
        'seller-prof-1',
        'asset-1',
        25,
        mockManager,
      );
      expect(mockOwnershipService.addUnits).toHaveBeenCalledWith(
        trade.buyer,
        'asset-1',
        25,
        mockManager,
      );
      expect(resolved.status).toBe(DisputeStatus.RESOLVED_FAVOR_SELLER);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'buyer-user-1',
        'dispute.resolved',
        expect.objectContaining({
          status: DisputeStatus.RESOLVED_FAVOR_SELLER,
        }),
      );
    });
  });
});
