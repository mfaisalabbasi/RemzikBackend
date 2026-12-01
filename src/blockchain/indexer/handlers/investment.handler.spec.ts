jest.mock('../../../investment/investment.entity', () => ({
  Investment: class Investment {},
}));
jest.mock('../../../investment/enums/investment-status.enum', () => ({
  InvestmentStatus: {
    PENDING: 'PENDING',
    PROCESSING: 'PROCESSING',
    CONFIRMED: 'CONFIRMED',
    FAILED: 'FAILED',
  },
}));
jest.mock('../../../ownership/ownership.service', () => ({
  OwnershipService: class OwnershipService {},
}));
jest.mock('../../../ownership/ownership.entity', () => ({
  Ownership: class Ownership {},
}));
jest.mock('../../../asset/asset.entity', () => ({
  Asset: class Asset {},
}));
jest.mock('../../../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));
jest.mock('../../../investor/investor.entity', () => ({
  InvestorProfile: class InvestorProfile {},
}));
jest.mock('../../../tokenization/entities/asset-token.entity', () => ({
  AssetToken: class AssetToken {},
}));

import { InvestmentHandler } from './investment.handler';

describe('InvestmentHandler', () => {
  let handler: InvestmentHandler;
  let mockDataSource: any;
  let mockOwnershipService: any;
  let mockManager: any;

  const tokenAddr = '0x4444444444444444444444444444444444444444';
  const vaultAddr = '0x1111111111111111111111111111111111111111';
  const recipientWallet = '0x3333333333333333333333333333333333333333';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  const makeQb = (result: any) => ({
    innerJoinAndSelect: jest.fn().mockReturnThis(),
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(result),
  });

  beforeEach(() => {
    mockOwnershipService = {
      addShares: jest.fn().mockResolvedValue(undefined),
    };

    mockManager = {
      findOne: jest.fn(),
      create: jest.fn((_entity, data) => ({ id: 'inv-new', ...data })),
      save: jest.fn(async (_entityOrObj, objOrUndefined) =>
        objOrUndefined !== undefined ? objOrUndefined : _entityOrObj,
      ),
      createQueryBuilder: jest.fn(),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    handler = new InvestmentHandler(mockDataSource, mockOwnershipService);
  });

  it('skips duplicate work when existing investment is already CONFIRMED', async () => {
    mockManager.findOne.mockResolvedValueOnce({
      id: 'inv-1',
      txHash,
      status: 'CONFIRMED',
    });

    await handler.handleEvent({
      tokenAddress: tokenAddr,
      treasuryAddress: vaultAddr,
      recipientWallet,
      amountUnits: '10',
      txHash,
      blockNumber: 500,
    });

    expect(mockOwnershipService.addShares).not.toHaveBeenCalled();
  });

  it('confirms an active PENDING intent and allocates shares without double-deducting token shares', async () => {
    const investor = {
      id: 'inv-prof-1',
      user: { walletAddress: recipientWallet },
    };
    const product = {
      id: 'prod-1',
      unitPrice: 100,
      funded: 0,
      investors: 0,
      asset: { id: 'asset-1' },
    };
    const token = {
      id: 'tok-1',
      productId: 'prod-1',
      sharePrice: 100,
      availableShares: 50,
    };
    const activeIntent = {
      id: 'intent-1',
      investorId: 'inv-prof-1',
      productId: 'prod-1',
      amount: 1000,
      units: 10,
      status: 'PENDING',
    };

    mockManager.findOne
      .mockResolvedValueOnce(null) // no existing txHash investment
      .mockResolvedValueOnce(null); // no existing ownership yet

    mockManager.createQueryBuilder
      .mockReturnValueOnce(makeQb(investor))
      .mockReturnValueOnce(makeQb(product))
      .mockReturnValueOnce(makeQb(token))
      .mockReturnValueOnce(makeQb(activeIntent))
      .mockReturnValueOnce(makeQb({ ...product }));

    await handler.handleEvent({
      tokenAddress: tokenAddr,
      treasuryAddress: vaultAddr,
      recipientWallet,
      amountUnits: '10',
      txHash,
      blockNumber: 505,
    });

    expect(activeIntent.status).toBe('CONFIRMED');
    expect(activeIntent.txHash).toBe(txHash);
    expect(token.availableShares).toBe(50); // reserved earlier, not deducted again
    expect(mockOwnershipService.addShares).toHaveBeenCalledWith(
      investor,
      product.asset,
      10,
      mockManager,
      'prod-1',
    );
  });
});
