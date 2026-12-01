import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./governance.service', () => ({
  GovernanceService: class GovernanceService {},
}));

jest.mock('../asset/asset.entity', () => ({
  Asset: class Asset {},
}));

jest.mock('./governance.entity', () => ({
  GovernanceProposal: class GovernanceProposal {},
}));

import { IsNull } from 'typeorm';
import { GovernanceController } from './governance.controller';

describe('GovernanceController', () => {
  let controller: GovernanceController;
  let mockGovernanceService: any;
  let mockAssetRepo: any;
  let mockProposalRepo: any;

  const govAddr = '0x5555555555555555555555555555555555555555';

  beforeEach(() => {
    mockGovernanceService = {
      proposeAction: jest.fn().mockResolvedValue({ id: 'prop-db-1' }),
      executeProposal: jest.fn().mockResolvedValue({ success: true }),
      triggerLiquidation: jest.fn().mockResolvedValue({ success: true }),
    };

    mockAssetRepo = {
      findOne: jest.fn(),
    };

    mockProposalRepo = {
      find: jest.fn().mockResolvedValue([]),
    };

    controller = new GovernanceController(
      mockGovernanceService,
      mockAssetRepo,
      mockProposalRepo,
    );
  });

  describe('getProposals', () => {
    it('returns all proposals for asset when productId is omitted', async () => {
      await controller.getProposals('asset-1');

      expect(mockProposalRepo.find).toHaveBeenCalledWith({
        where: { asset: { id: 'asset-1' } },
        relations: ['product'],
        order: { createdAt: 'DESC' },
      });
    });

    it('falls back to productId IS NULL proposals when tranche-scoped list is empty', async () => {
      mockProposalRepo.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'legacy-prop' }]);

      const res = await controller.getProposals('asset-1', 'prod-1');

      expect(mockProposalRepo.find).toHaveBeenNthCalledWith(1, {
        where: { asset: { id: 'asset-1' }, productId: 'prod-1' },
        relations: ['product'],
        order: { createdAt: 'DESC' },
      });
      expect(mockProposalRepo.find).toHaveBeenNthCalledWith(2, {
        where: { asset: { id: 'asset-1' }, productId: IsNull() },
        relations: ['product'],
        order: { createdAt: 'DESC' },
      });
      expect(res).toEqual([{ id: 'legacy-prop' }]);
    });
  });

  describe('propose, execute, and liquidate', () => {
    it('rejects propose when description or duration is missing', async () => {
      await expect(controller.propose('asset-1', '', 7)).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.propose('asset-1', 'Upgrade', 0)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('delegates propose and execute with resolved productId', async () => {
      await controller.propose('asset-1', 'Roof repair', 14, 'prod-1');
      expect(mockGovernanceService.proposeAction).toHaveBeenCalledWith(
        'asset-1',
        'Roof repair',
        14,
        'prod-1',
      );

      await controller.execute('asset-1', 3, undefined, 'prod-query');
      expect(mockGovernanceService.executeProposal).toHaveBeenCalledWith(
        'asset-1',
        3,
        'prod-query',
      );
    });

    it('throws NotFoundException on liquidate when asset or governanceAddress is missing', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce(null);
      await expect(controller.liquidate('missing-asset')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('resolves governanceAddress for matching tranche and calls triggerLiquidation', async () => {
      mockAssetRepo.findOne.mockResolvedValueOnce({
        id: 'asset-1',
        products: [
          {
            id: 'prod-1',
            governanceAddress: govAddr,
            createdAt: new Date('2026-11-01T00:00:00Z'),
          },
        ],
      });

      await controller.liquidate('asset-1', 'prod-1');
      expect(mockGovernanceService.triggerLiquidation).toHaveBeenCalledWith(
        'asset-1',
        govAddr,
        'prod-1',
      );
    });
  });
});
