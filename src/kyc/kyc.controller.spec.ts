import { BadRequestException } from '@nestjs/common';

jest.mock('./kyc.service', () => ({
  KycService: class KycService {},
}));

jest.mock('../auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

jest.mock('../auth/guards/roles.guard', () => ({
  RolesGuard: class RolesGuard {},
}));

import { KycController } from './kyc.controller';

describe('KycController', () => {
  let controller: KycController;
  let mockKycService: any;

  beforeEach(() => {
    mockKycService = {
      submitKyc: jest.fn().mockResolvedValue({ id: 'kyc-1' }),
      reviewKyc: jest
        .fn()
        .mockResolvedValue({ id: 'kyc-1', status: 'APPROVED' }),
    };

    controller = new KycController(mockKycService);
  });

  it('throws BadRequestException when idDocument or addressProof file is missing', () => {
    const dto: any = { fullName: 'Muhammad Faisal', dob: '1998-01-01' };

    expect(() =>
      controller.submit({ user: { userId: 'u-1' } }, dto, {
        idDocument: [{ originalname: 'id.png' } as any],
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      controller.submit({ user: { userId: 'u-1' } }, dto, {
        addressProof: [{ originalname: 'bill.pdf' } as any],
      }),
    ).toThrow(BadRequestException);
  });

  it('delegates submit and review to KycService', async () => {
    const dto: any = { fullName: 'Muhammad Faisal', dob: '1998-01-01' };
    const idFile: any = { originalname: 'id.png' };
    const addrFile: any = { originalname: 'bill.pdf' };

    await controller.submit({ user: { userId: 'u-1' } }, dto, {
      idDocument: [idFile],
      addressProof: [addrFile],
    });

    expect(mockKycService.submitKyc).toHaveBeenCalledWith(
      'u-1',
      dto,
      idFile,
      addrFile,
    );

    await controller.review('kyc-1', { status: 'APPROVED' } as any);
    expect(mockKycService.reviewKyc).toHaveBeenCalledWith('kyc-1', {
      status: 'APPROVED',
    });
  });
});
