jest.mock('./ledger.entity', () => ({
  LedgerEntry: class LedgerEntry {},
}));

jest.mock('./enums/ledger-source.enum', () => ({
  LedgerSource: {
    INVESTMENT_CONFIRMATION: 'INVESTMENT_CONFIRMATION',
    SECONDARY_MARKET_TRADE: 'SECONDARY_MARKET_TRADE',
    DISTRIBUTION: 'DISTRIBUTION',
  },
}));

jest.mock('./enums/ledger-type.enum', () => ({
  LedgerType: {
    CREDIT: 'CREDIT',
    DEBIT: 'DEBIT',
    ESCROW_LOCK: 'ESCROW_LOCK',
    DISPUTE_ADJUSTMENT: 'DISPUTE_ADJUSTMENT',
  },
}));

import { LedgerService } from './ledger.service';
import { LedgerSource } from './enums/ledger-source.enum';
import { LedgerType } from './enums/ledger-type.enum';

describe('LedgerService', () => {
  let service: LedgerService;
  let mockLedgerRepo: any;
  let mockManagerRepo: any;
  let mockManager: any;

  beforeEach(() => {
    mockLedgerRepo = {
      find: jest.fn(),
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (obj) => ({ id: 'led-1', ...obj })),
      createQueryBuilder: jest.fn(),
    };

    mockManagerRepo = {
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (obj) => ({ id: 'led-tx-1', ...obj })),
    };

    mockManager = {
      getRepository: jest.fn(() => mockManagerRepo),
    };

    service = new LedgerService(mockLedgerRepo);
  });

  describe('findByUser', () => {
    it('returns stored ledger entries when user has transactions', async () => {
      const existing = [{ id: 'led-real', userId: 'u-1', amount: 500 }];
      mockLedgerRepo.find.mockResolvedValueOnce(existing);

      const res = await service.findByUser('u-1');
      expect(res).toEqual(existing);
    });

    it('returns initial demo deposit entry when user has no stored transactions', async () => {
      mockLedgerRepo.find.mockResolvedValueOnce([]);

      const res = await service.findByUser('u-new');
      expect(res).toHaveLength(1);
      expect(res[0]).toEqual(
        expect.objectContaining({
          id: 'dummy-init-u-new',
          userId: 'u-new',
          amount: 15000.0,
          type: LedgerType.CREDIT,
          source: LedgerSource.INVESTMENT_CONFIRMATION,
        }),
      );
    });
  });

  describe('createEntry, record, and recordDisputeAdjustment', () => {
    it('creates and saves a ledger entry with numeric amount using provided EntityManager', async () => {
      const saved = await service.createEntry(
        'u-1',
        '250.5' as any,
        LedgerType.CREDIT,
        LedgerSource.DISTRIBUTION,
        'Q4 Yield',
        mockManager,
      );

      expect(mockManagerRepo.create).toHaveBeenCalledWith({
        userId: 'u-1',
        amount: 250.5,
        type: LedgerType.CREDIT,
        source: LedgerSource.DISTRIBUTION,
        note: 'Q4 Yield',
      });
      expect(mockManagerRepo.save).toHaveBeenCalled();
      expect(saved.id).toBe('led-tx-1');
    });

    it('records structured payload via default repository when manager is omitted', async () => {
      const payload = {
        userId: 'u-1',
        amount: -100,
        type: LedgerType.ESCROW_LOCK,
        source: LedgerSource.SECONDARY_MARKET_TRADE,
        reference: 'trade-99',
        description: 'Locked for trade',
      };

      const saved = await service.record(payload);
      expect(mockLedgerRepo.create).toHaveBeenCalledWith(payload);
      expect(mockLedgerRepo.save).toHaveBeenCalled();
      expect(saved.id).toBe('led-1');
    });

    it('records dispute adjustment entry with numeric amount and referenceId', async () => {
      const saved = await service.recordDisputeAdjustment(
        'u-1',
        '750' as any,
        'disp-42',
        mockManager,
      );

      expect(mockManagerRepo.save).toHaveBeenCalledWith({
        userId: 'u-1',
        type: LedgerType.DISPUTE_ADJUSTMENT,
        amount: 750,
        reference: 'disp-42',
      });
      expect(saved.id).toBe('led-tx-1');
    });
  });

  describe('findByFilter', () => {
    it('applies userId, optional type, and optional source filters ordered by createdAt DESC', async () => {
      const expected = [{ id: 'led-filtered' }];
      const qb: any = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValueOnce(expected),
      };
      mockLedgerRepo.createQueryBuilder.mockReturnValueOnce(qb);

      const res = await service.findByFilter(
        'u-1',
        LedgerType.DEBIT,
        LedgerSource.SECONDARY_MARKET_TRADE,
      );

      expect(qb.where).toHaveBeenCalledWith('ledger.userId = :userId', {
        userId: 'u-1',
      });
      expect(qb.andWhere).toHaveBeenNthCalledWith(1, 'ledger.type = :type', {
        type: LedgerType.DEBIT,
      });
      expect(qb.andWhere).toHaveBeenNthCalledWith(
        2,
        'ledger.source = :source',
        { source: LedgerSource.SECONDARY_MARKET_TRADE },
      );
      expect(qb.orderBy).toHaveBeenCalledWith('ledger.createdAt', 'DESC');
      expect(res).toEqual(expected);
    });
  });
});
