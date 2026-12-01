import { BadRequestException } from '@nestjs/common';

jest.mock('./trade.service', () => ({
  TradeService: class TradeService {},
}));

jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => () => {},
}));

jest.mock('src/auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

jest.mock('src/investor/investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));

import { TradeController } from './trade.controller';

describe('TradeController', () => {
  let controller: TradeController;
  let mockTradeService: any;
  let mockInvestorRepo: any;

  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    jest.clearAllMocks();

    mockTradeService = {
      createTrade: jest.fn().mockResolvedValue({ id: 'tr-1' }),
      createTradeIntent: jest.fn().mockResolvedValue({ id: 'intent-1' }),
      submitOnChainTransaction: jest.fn().mockResolvedValue(undefined),
      verifyOnChainTrade: jest
        .fn()
        .mockResolvedValue({ id: 'intent-1', status: 'SETTLED' }),
      syncOnChainTrade: jest.fn().mockResolvedValue({ id: 'tr-sync-1' }),
      executeTrade: jest.fn().mockResolvedValue({ id: 'tr-escrow-1' }),
      getLiveStatus: jest.fn(),
      getTrades: jest.fn().mockResolvedValue([]),
      getUserTrades: jest.fn().mockResolvedValue([]),
      settleTrade: jest
        .fn()
        .mockResolvedValue({ id: 'tr-1', status: 'SETTLED' }),
      cancelTradeIntent: jest
        .fn()
        .mockResolvedValue({ id: 'intent-1', status: 'CANCELLED' }),
    };

    mockInvestorRepo = {
      findOne: jest.fn(),
    };

    controller = new TradeController(mockTradeService, mockInvestorRepo);
  });

  describe('session and profile guards', () => {
    it('throws BadRequestException when userId is missing', async () => {
      await expect(controller.create('', {} as any)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        controller.createIntent('', { listingId: 'lst-1' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        controller.submitTransaction('', 'tr-1', { txHash }),
      ).rejects.toThrow(BadRequestException);
      await expect(controller.execute('', 'lst-1', {})).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.settle('', 'tr-1')).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.cancelIntent('', 'tr-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when investor profile is not found', async () => {
      mockInvestorRepo.findOne.mockResolvedValueOnce(null);
      await expect(controller.create('user-1', {} as any)).rejects.toThrow(
        /Investor profile for seller not found/,
      );

      mockInvestorRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        controller.createIntent('user-1', { listingId: 'lst-1' }),
      ).rejects.toThrow(/Investor profile for buyer not found/);

      mockInvestorRepo.findOne.mockResolvedValueOnce(null);
      await expect(controller.execute('user-1', 'lst-1', {})).rejects.toThrow(
        /Investor profile for buyer not found/,
      );
    });
  });

  describe('trade lifecycle delegation', () => {
    it('creates trade and trade intent using resolved investor profile', async () => {
      const profile = { id: 'inv-1', user: { id: 'user-1' } };
      mockInvestorRepo.findOne.mockResolvedValueOnce(profile);

      await controller.create('user-1', { listingId: 'lst-1' } as any);
      expect(mockTradeService.createTrade).toHaveBeenCalledWith(profile, {
        listingId: 'lst-1',
      });

      mockInvestorRepo.findOne.mockResolvedValueOnce(profile);
      await controller.createIntent('user-1', { listingId: 'lst-1' });
      expect(mockTradeService.createTradeIntent).toHaveBeenCalledWith(
        'lst-1',
        profile,
        'ON_CHAIN',
      );
    });

    it('submits on-chain tx then triggers verifyOnChainTrade', async () => {
      await controller.submitTransaction('user-1', 'tr-1', { txHash });

      expect(mockTradeService.submitOnChainTransaction).toHaveBeenCalledWith(
        'user-1',
        'tr-1',
        txHash,
      );
      expect(mockTradeService.verifyOnChainTrade).toHaveBeenCalledWith(
        'tr-1',
        txHash,
      );
    });

    it('handles ON_CHAIN sync, missing txHash, and OFF_CHAIN execution in execute()', async () => {
      const buyer = { id: 'inv-buyer', user: { id: 'user-1' } };

      mockInvestorRepo.findOne.mockResolvedValueOnce(buyer);
      await expect(
        controller.execute('user-1', 'lst-1', { settlementMode: 'ON_CHAIN' }),
      ).rejects.toThrow(/Transaction hash is required/);

      mockInvestorRepo.findOne.mockResolvedValueOnce(buyer);
      await controller.execute('user-1', 'lst-1', {
        settlementMode: 'ON_CHAIN',
        txHash,
      });
      expect(mockTradeService.syncOnChainTrade).toHaveBeenCalledWith(
        'lst-1',
        buyer,
        txHash,
      );

      mockInvestorRepo.findOne.mockResolvedValueOnce(buyer);
      await controller.execute('user-1', 'lst-1', {});
      expect(mockTradeService.executeTrade).toHaveBeenCalledWith(
        'lst-1',
        buyer,
        'OFF_CHAIN',
      );
    });

    it('auto-verifies PENDING trade with txHash on getLiveTradeStatus and delegates settle/cancel/list routes', async () => {
      mockTradeService.getLiveStatus
        .mockResolvedValueOnce({ id: 'tr-1', status: 'PENDING', txHash })
        .mockResolvedValueOnce({ id: 'tr-1', status: 'SETTLED', txHash });

      const status = await controller.getLiveTradeStatus('user-1', 'tr-1');
      expect(mockTradeService.verifyOnChainTrade).toHaveBeenCalledWith(
        'tr-1',
        txHash,
      );
      expect(status).toEqual({ id: 'tr-1', status: 'SETTLED', txHash });

      await controller.allTrades();
      expect(mockTradeService.getTrades).toHaveBeenCalledTimes(1);

      await controller.getActiveTrades('user-1');
      expect(mockTradeService.getUserTrades).toHaveBeenCalledWith('user-1');

      await controller.settle('user-1', 'tr-1');
      expect(mockTradeService.settleTrade).toHaveBeenCalledWith(
        'tr-1',
        'user-1',
      );

      await controller.cancelIntent('user-1', 'tr-1');
      expect(mockTradeService.cancelTradeIntent).toHaveBeenCalledWith(
        'tr-1',
        'user-1',
      );
    });
  });
});
