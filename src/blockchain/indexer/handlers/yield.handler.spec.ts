import { ethers } from 'ethers';

jest.mock('../../../distribution/distribution.entity', () => ({
  Distribution: class Distribution {},
}));
jest.mock('../../../distribution/enums/payout-status.enum', () => ({
  PayoutStatus: { PENDING: 'PENDING', PAID: 'PAID' },
}));

import { YieldHandler } from './yield.handler';

describe('YieldHandler', () => {
  let handler: YieldHandler;
  let mockDataSource: any;
  let mockDistRepo: any;
  let mockManager: any;

  const vaultAddr = '0x1111111111111111111111111111111111111111';
  const accountAddr = '0x3333333333333333333333333333333333333333';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockDistRepo = {
      createQueryBuilder: jest.fn(),
    };

    mockManager = {
      getRepository: jest.fn(() => mockDistRepo),
      save: jest.fn(async (d) => d),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    handler = new YieldHandler(mockDataSource);
  });

  it('decodes bytes32 batchId and marks OFF_CHAIN distributions as PAID on handleYieldRecorded', async () => {
    const encodedBatch = ethers.encodeBytes32String('batch-dec-2026');
    const dist: any = {
      id: 'd-1',
      batchId: 'batch-dec-2026',
      distributionMode: 'OFF_CHAIN',
      status: 'PENDING',
    };

    const qb: any = {
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValueOnce([dist]),
    };
    mockDistRepo.createQueryBuilder.mockReturnValueOnce(qb);

    await handler.handleYieldRecorded({
      batchId: encodedBatch,
      propertyAddress: vaultAddr,
      totalNetYield: '2500000',
      txHash,
    });

    expect(qb.where).toHaveBeenCalledWith('dist.batchId = :batchId', {
      batchId: 'batch-dec-2026',
    });
    expect(dist.status).toBe('PAID');
    expect(mockManager.save).toHaveBeenCalledWith(dist);
  });

  it('marks individual distribution PAID on handleYieldClaimed and skips if already PAID', async () => {
    const dist: any = {
      id: 'd-claim-1',
      batchId: 'batch-1',
      status: 'PENDING',
    };

    const qb1: any = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValueOnce(dist),
    };
    mockDistRepo.createQueryBuilder.mockReturnValueOnce(qb1);

    await handler.handleYieldClaimed({
      batchId: 'batch-1',
      account: accountAddr,
      amount: '1000',
      txHash,
    });

    expect(dist.status).toBe('PAID');
    expect(mockManager.save).toHaveBeenCalledTimes(1);

    // Already PAID -> no second save
    const qb2: any = {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValueOnce({ ...dist, status: 'PAID' }),
    };
    mockDistRepo.createQueryBuilder.mockReturnValueOnce(qb2);

    await handler.handleYieldClaimed({
      batchId: 'batch-1',
      account: accountAddr,
      amount: '1000',
      txHash,
    });
    expect(mockManager.save).toHaveBeenCalledTimes(1);
  });
});
