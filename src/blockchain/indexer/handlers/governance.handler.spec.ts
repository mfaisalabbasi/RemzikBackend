jest.mock('../../../governance/governance.entity', () => ({
  GovernanceProposal: class GovernanceProposal {},
}));

jest.mock('../../../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('../../../user/user.entity', () => ({
  User: class User {},
}));

import { GovernanceHandler } from './governance.handler';

describe('GovernanceHandler', () => {
  let handler: GovernanceHandler;
  let mockDataSource: any;
  let mockManager: any;

  const govAddr = '0x5555555555555555555555555555555555555555';
  const voterWallet = '0x3333333333333333333333333333333333333333';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockManager = {
      findOne: jest.fn(),
      create: jest.fn((_entity, data) => ({ id: 'prop-db-1', ...data })),
      save: jest.fn(async (obj) => obj),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockManager)),
    };

    handler = new GovernanceHandler(mockDataSource);
  });

  it('creates a PENDING proposal on handleProposalCreated and skips duplicates', async () => {
    mockManager.findOne
      .mockResolvedValueOnce({
        id: 'prod-1',
        asset: { id: 'asset-1' },
      })
      .mockResolvedValueOnce(null);

    await handler.handleProposalCreated({
      proposalId: 1,
      assetAddress: govAddr,
      description: 'Approve property renovation budget',
      txHash,
      blockNumber: 120,
    });

    expect(mockManager.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        proposalId: 1,
        description: 'Approve property renovation budget',
        status: 'PENDING',
      }),
    );
    expect(mockManager.save).toHaveBeenCalledTimes(1);

    // Duplicate proposalId for same asset is skipped
    mockManager.findOne
      .mockResolvedValueOnce({
        id: 'prod-1',
        asset: { id: 'asset-1' },
      })
      .mockResolvedValueOnce({ id: 'existing-prop' });

    await handler.handleProposalCreated({
      proposalId: 1,
      assetAddress: govAddr,
      description: 'Duplicate',
      txHash,
      blockNumber: 121,
    });

    expect(mockManager.save).toHaveBeenCalledTimes(1);
  });

  it('logs vote even if voter wallet has no linked local User profile', async () => {
    mockManager.findOne
      .mockResolvedValueOnce({ id: 'p-1', proposalId: 2 })
      .mockResolvedValueOnce(null);

    await expect(
      handler.handleVoted({
        proposalId: 2,
        voterWallet,
        support: true,
        weight: '500',
        txHash,
      }),
    ).resolves.toBeUndefined();
  });

  it('updates proposal status to EXECUTED on handleProposalExecuted and skips if already EXECUTED', async () => {
    mockManager.findOne.mockResolvedValueOnce({
      id: 'p-uuid-1',
      proposalId: 3,
      status: 'PENDING',
    });

    await handler.handleProposalExecuted({ proposalId: 3, txHash });
    expect(mockManager.update).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'p-uuid-1' },
      { status: 'EXECUTED' },
    );

    mockManager.findOne.mockResolvedValueOnce({
      id: 'p-uuid-1',
      proposalId: 3,
      status: 'EXECUTED',
    });

    await handler.handleProposalExecuted({ proposalId: 3, txHash });
    expect(mockManager.update).toHaveBeenCalledTimes(1);
  });
});
