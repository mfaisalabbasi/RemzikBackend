import { BadRequestException, NotFoundException } from '@nestjs/common';

jest.mock('./kyc.entity', () => ({
  KycProfile: class KycProfile {},
}));

jest.mock('../user/user.entity', () => ({
  User: class User {},
}));

jest.mock('./enums/kyc-status.enum', () => ({
  KycStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../storage/storage.service', () => ({
  StorageService: class StorageService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { KycService } from './kyc.service';
import { KycStatus } from './enums/kyc-status.enum';

describe('KycService', () => {
  let service: KycService;
  let mockKycRepo: any;
  let mockUserRepo: any;
  let mockStorageService: any;
  let mockNotificationOrchestrator: any;

  const idFile: any = { originalname: 'id.png', mimetype: 'image/png' };
  const addrFile: any = {
    originalname: 'bill.pdf',
    mimetype: 'application/pdf',
  };

  beforeEach(() => {
    mockKycRepo = {
      findOne: jest.fn(),
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (k) => ({ id: 'kyc-1', ...k })),
      find: jest.fn().mockResolvedValue([]),
    };

    mockUserRepo = {
      findOne: jest.fn(),
    };

    mockStorageService = {
      uploadFile: jest
        .fn()
        .mockResolvedValueOnce('https://storage.example.com/id.png')
        .mockResolvedValueOnce('https://storage.example.com/bill.pdf'),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new KycService(
      mockKycRepo,
      mockUserRepo,
      mockStorageService,
      mockNotificationOrchestrator,
    );
  });

  describe('submitKyc', () => {
    it('throws NotFoundException when user does not exist', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.submitKyc(
          'missing-user',
          { fullName: 'Muhammad Faisal', dob: '1998-01-01' } as any,
          idFile,
          addrFile,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects modification when existing KYC is already APPROVED', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({ id: 'user-1' });
      mockKycRepo.findOne.mockResolvedValueOnce({
        id: 'kyc-1',
        status: KycStatus.APPROVED,
      });

      await expect(
        service.submitKyc(
          'user-1',
          { fullName: 'Muhammad Faisal', dob: '1998-01-01' } as any,
          idFile,
          addrFile,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('uploads documents, creates PENDING KYC record, and dispatches kyc.submitted notification', async () => {
      const user = { id: 'user-1', name: 'Muhammad Faisal' };
      mockUserRepo.findOne.mockResolvedValueOnce(user);
      mockKycRepo.findOne.mockResolvedValueOnce(null);

      const saved = await service.submitKyc(
        'user-1',
        { fullName: 'Muhammad Faisal', dob: '1998-01-01' } as any,
        idFile,
        addrFile,
      );

      expect(mockStorageService.uploadFile).toHaveBeenNthCalledWith(
        1,
        idFile,
        'kyc/id-documents',
      );
      expect(mockStorageService.uploadFile).toHaveBeenNthCalledWith(
        2,
        addrFile,
        'kyc/address-proofs',
      );
      expect(saved.status).toBe(KycStatus.PENDING);
      expect(saved.idDocumentUrl).toBe('https://storage.example.com/id.png');
      expect(saved.addressProofUrl).toBe(
        'https://storage.example.com/bill.pdf',
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'kyc.submitted',
        expect.objectContaining({ title: 'KYC Documents Submitted' }),
      );
    });
  });

  describe('reviewKyc, approve, reject, and findAllPending', () => {
    it('throws NotFoundException when KYC record is missing on review', async () => {
      mockKycRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.reviewKyc('missing-kyc', { status: KycStatus.APPROVED } as any),
      ).rejects.toThrow(NotFoundException);
    });

    it('approves KYC and sends kyc.approved notification', async () => {
      const kyc: any = {
        id: 'kyc-1',
        status: KycStatus.PENDING,
        user: { id: 'user-1' },
      };
      mockKycRepo.findOne.mockResolvedValueOnce(kyc).mockResolvedValueOnce(kyc);

      await service.reviewKyc('kyc-1', { status: KycStatus.APPROVED } as any);

      expect(kyc.status).toBe(KycStatus.APPROVED);
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'kyc.approved',
        expect.objectContaining({ title: 'KYC Verified!' }),
      );
    });

    it('rejects KYC with reason and sends kyc.rejected notification', async () => {
      const kyc: any = {
        id: 'kyc-1',
        status: KycStatus.PENDING,
        user: { id: 'user-1' },
      };
      mockKycRepo.findOne.mockResolvedValueOnce(kyc).mockResolvedValueOnce(kyc);

      await service.reviewKyc('kyc-1', { status: KycStatus.REJECTED } as any);

      expect(kyc.status).toBe(KycStatus.REJECTED);
      expect(kyc.rejectionReason).toBe('Review failed');
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'user-1',
        'kyc.rejected',
        expect.objectContaining({ reason: 'Review failed' }),
      );
    });

    it('queries PENDING KYC records on findAllPending', async () => {
      await service.findAllPending();
      expect(mockKycRepo.find).toHaveBeenCalledWith({
        where: { status: KycStatus.PENDING },
        relations: ['user'],
      });
    });
  });
});
