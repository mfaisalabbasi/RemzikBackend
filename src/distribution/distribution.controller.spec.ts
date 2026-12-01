import { BadRequestException, UnauthorizedException } from '@nestjs/common';

jest.mock('./distribution.service', () => ({
  DistributionService: class DistributionService {},
}));

jest.mock('src/auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

import { DistributionController } from './distribution.controller';

describe('DistributionController', () => {
  let controller: DistributionController;
  let mockService: any;

  beforeEach(() => {
    mockService = {
      triggerDistributionFromIncome: jest
        .fn()
        .mockResolvedValue({ success: true }),
      triggerYieldDistribution: jest.fn().mockResolvedValue({ success: true }),
      getGlobalPendingBatches: jest.fn().mockResolvedValue([]),
      approveDistributionBatch: jest.fn().mockResolvedValue({ success: true }),
      rejectDistributionBatch: jest.fn().mockResolvedValue({ affected: 1 }),
      getUserMerkleProof: jest.fn().mockResolvedValue({ proof: [] }),
      confirmOnChainClaim: jest.fn().mockResolvedValue({ success: true }),
      getUserDistributions: jest.fn().mockResolvedValue([]),
    };

    controller = new DistributionController(mockService);
  });

  it('throws UnauthorizedException when request has no userId', async () => {
    await expect(
      controller.triggerFromIncome({ incomeId: 'inc-1' }, { user: {} }, {}),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('throws BadRequestException on triggerFromIncome or confirmOnChainClaim when required field is missing', async () => {
    await expect(
      controller.triggerFromIncome({}, { user: { userId: 'u-1' } }, {}),
    ).rejects.toThrow(BadRequestException);

    await expect(
      controller.confirmOnChainClaim({}, { user: { userId: 'u-1' } }),
    ).rejects.toThrow(BadRequestException);
  });

  it('extracts x-organization-id header and delegates endpoints to DistributionService', async () => {
    const req = { user: { userId: 'u-9' } };
    const headers = { 'x-organization-id': '  org-jeddah-1  ' };

    await controller.triggerFromIncome(
      { incomeId: 'inc-1', productId: 'prod-1' },
      req,
      headers,
    );
    expect(mockService.triggerDistributionFromIncome).toHaveBeenCalledWith(
      'inc-1',
      'u-9',
      'prod-1',
      'org-jeddah-1',
    );

    await controller.distribute('asset-1', 5000, 'prod-1', req, headers);
    expect(mockService.triggerYieldDistribution).toHaveBeenCalledWith(
      'u-9',
      'asset-1',
      5000,
      undefined,
      'prod-1',
      'org-jeddah-1',
    );

    await controller.getPendingBatches(headers);
    expect(mockService.getGlobalPendingBatches).toHaveBeenCalledWith(
      'org-jeddah-1',
    );

    await controller.approveBatch('BATCH-1', req, headers);
    expect(mockService.approveDistributionBatch).toHaveBeenCalledWith(
      'BATCH-1',
      'u-9',
      'org-jeddah-1',
    );

    await controller.rejectBatch('BATCH-1', '', req, headers);
    expect(mockService.rejectDistributionBatch).toHaveBeenCalledWith(
      'BATCH-1',
      'Rejected by admin',
      'u-9',
      'org-jeddah-1',
    );

    await controller.getYieldProof('BATCH-1', req);
    expect(mockService.getUserMerkleProof).toHaveBeenCalledWith(
      'BATCH-1',
      'u-9',
    );

    await controller.confirmOnChainClaim({ batchId: 'BATCH-1' }, req);
    expect(mockService.confirmOnChainClaim).toHaveBeenCalledWith(
      'BATCH-1',
      'u-9',
    );

    await controller.getMyDistributions(req);
    expect(mockService.getUserDistributions).toHaveBeenCalledWith('u-9');
  });
});
