import { BadRequestException } from '@nestjs/common';

jest.mock('./dispute.service', () => ({
  DisputeService: class DisputeService {},
}));

jest.mock('src/auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

import { DisputeController } from './dispute.controller';

describe('DisputeController', () => {
  let controller: DisputeController;
  let mockDisputeService: any;

  beforeEach(() => {
    mockDisputeService = {
      createDispute: jest.fn().mockResolvedValue({ id: 'disp-1' }),
      getUserDisputes: jest.fn().mockResolvedValue([{ id: 'disp-1' }]),
      getAllDisputes: jest
        .fn()
        .mockResolvedValue([{ id: 'disp-1' }, { id: 'disp-2' }]),
      resolveDispute: jest
        .fn()
        .mockResolvedValue({ id: 'disp-1', status: 'REJECTED' }),
    };

    controller = new DisputeController(mockDisputeService);
  });

  it('throws BadRequestException on create when userId is missing', async () => {
    await expect(
      controller.create('', { referenceId: 'ref-1' } as any),
    ).rejects.toThrow(BadRequestException);
    expect(mockDisputeService.createDispute).not.toHaveBeenCalled();
  });

  it('delegates create, findAll, getUserDisputes, getAllDisputes, and resolve to DisputeService', async () => {
    const createDto: any = {
      referenceId: 'trade-1',
      type: 'SECONDARY_TRADE',
      reason: 'Settlement delay',
    };
    await controller.create('user-1', createDto);
    expect(mockDisputeService.createDispute).toHaveBeenCalledWith(
      'user-1',
      createDto,
    );

    await controller.findAll('user-1');
    await controller.getUserDisputes('user-1');
    expect(mockDisputeService.getUserDisputes).toHaveBeenCalledTimes(2);

    await controller.getAllDisputes();
    expect(mockDisputeService.getAllDisputes).toHaveBeenCalledTimes(1);

    const resolveDto: any = { status: 'REJECTED', adminNote: 'No evidence' };
    await controller.resolve('disp-1', 'admin-1', resolveDto);
    expect(mockDisputeService.resolveDispute).toHaveBeenCalledWith(
      'disp-1',
      'admin-1',
      resolveDto,
    );
  });
});
