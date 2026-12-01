import { ethers } from 'ethers';

jest.mock('./governance.entity', () => ({
  GovernanceProposal: class GovernanceProposal {},
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

jest.mock('../blockchain/blockchain.service', () => ({
  BlockchainService: class BlockchainService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { GovernanceService } from './governance.service';

describe('GovernanceService', () => {
  let service: GovernanceService;
  let mockProposalRepo: any;
  let mockAssetRepo: any;
  let mockBlockchainService: any;
  let mockNotificationOrchestrator: any;

  const govAddr = '0x5555555555555555555555555555555555555555';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockProposalRepo = {
      save: jest.fn(async (p) => ({ id: 'prop-uuid-1', ...p })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockAssetRepo = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    mockBlockchainService = {
      createProposalOnChain: jest.fn(),
      executeProposalOnChain: jest.fn().mockResolvedValue({ hash: txHash }),
      triggerLiquidationOnChain: jest.fn().mockResolvedValue({ hash: txHash }),
      getProvider: jest.fn().mockReturnValue({}),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new GovernanceService(
      mockProposalRepo,
      mockAssetRepo,
      mockBlockchainService,
      mockNotificationOrchestrator,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('proposeAction', () => {
    it('throws when asset governance contract is not deployed', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'No Pod Asset',
        products: [],
      });

      await expect(
        service.proposeAction('asset-1', 'Change reserve', 7),
      ).rejects.toThrow(/Asset governance contract not found/);
    });

    it('throws when on-chain proposal receipt has status 0', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Al Hamdaniyah Plaza',
        partner: { user: { id: 'partner-user-1' } },
        products: [
          {
            id: 'prod-1',
            governanceAddress: govAddr,
            createdAt: new Date('2026-11-15T00:00:00Z'),
          },
        ],
      });

      mockBlockchainService.createProposalOnChain.mockResolvedValueOnce({
        hash: txHash,
        wait: jest.fn().mockResolvedValueOnce({ status: 0, logs: [] }),
      });

      await expect(
        service.proposeAction('asset-1', 'Reverted proposal', 7, 'prod-1'),
      ).rejects.toThrow(/On-chain proposal transaction failed/);
    });

    it('parses ProposalCreated event from receipt, saves proposal, and notifies partner', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Al Hamdaniyah Plaza',
        partner: { user: { id: 'partner-user-1' } },
        products: [
          {
            id: 'prod-1',
            productName: 'Tranche A',
            governanceAddress: govAddr,
            createdAt: new Date('2026-11-15T00:00:00Z'),
          },
        ],
      });

      const iface = new ethers.Interface([
        'event ProposalCreated(uint256 indexed proposalId, string description, uint256 deadline)',
      ]);
      const encoded = iface.encodeEventLog(iface.getEvent('ProposalCreated')!, [
        42n,
        'Approve maintenance capex',
        1800000000n,
      ]);

      mockBlockchainService.createProposalOnChain.mockResolvedValueOnce({
        hash: txHash,
        wait: jest.fn().mockResolvedValueOnce({
          status: 1,
          logs: [
            {
              address: govAddr,
              topics: encoded.topics,
              data: encoded.data,
            },
          ],
        }),
      });

      const saved = await service.proposeAction(
        'asset-1',
        'Approve maintenance capex',
        7,
        'prod-1',
      );

      expect(saved.proposalId).toBe(42);
      expect(saved.status).toBe('PENDING');
      expect(saved.txHash).toBe(txHash);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'partner-user-1',
        'governance.proposal_created',
        expect.objectContaining({ proposalId: 42, assetId: 'asset-1' }),
      );
    });
  });

  describe('executeProposal & triggerLiquidation', () => {
    it('executes proposal on-chain and updates status to EXECUTED', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Jeddah Tower',
        partner: { user: { id: 'partner-user-1' } },
        products: [
          {
            id: 'prod-1',
            governanceAddress: govAddr,
            createdAt: new Date(),
          },
        ],
      });

      const res = await service.executeProposal('asset-1', 42, 'prod-1');

      expect(res).toEqual({ success: true });
      expect(mockBlockchainService.executeProposalOnChain).toHaveBeenCalledWith(
        govAddr,
        42,
      );
      expect(mockProposalRepo.update).toHaveBeenCalledWith(
        { asset: { id: 'asset-1' }, proposalId: 42, productId: 'prod-1' },
        { status: 'EXECUTED' },
      );
    });

    it('syncs local LIQUIDATED state gracefully when contract throws EnforcedPause', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        title: 'Jeddah Tower',
        partner: { user: { id: 'partner-user-1' } },
      });
      mockBlockchainService.triggerLiquidationOnChain.mockRejectedValueOnce(
        new Error('execution reverted: EnforcedPause()'),
      );

      const res = await service.triggerLiquidation('asset-1', govAddr);

      expect(res.success).toBe(true);
      expect(mockProposalRepo.update).toHaveBeenCalledWith(
        { asset: { id: 'asset-1' } },
        { status: 'LIQUIDATED' },
      );
      expect(mockAssetRepo.update).toHaveBeenCalledWith(
        { id: 'asset-1' },
        { status: 'LIQUIDATED' },
      );
    });
  });
});
