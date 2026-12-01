import {
  BadRequestException,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import * as nodemailer from 'nodemailer';
import { createHash } from 'node:crypto';

jest.mock('bcrypt', () => ({
  hash: jest.fn(async (val: string) => `hashed:${val}`),
  compare: jest.fn(
    async (plain: string, hashed: string) => hashed === `hashed:${plain}`,
  ),
}));

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

jest.mock('./user.entity', () => ({
  User: class User {},
}));

jest.mock('./enums/user-role.enum', () => ({
  UserRole: {
    ADMIN: 'ADMIN',
    INVESTOR: 'INVESTOR',
    PARTNER: 'PARTNER',
  },
}));

jest.mock('../kyc/kyc.entity', () => ({
  KycProfile: class KycProfile {
    fullName!: string;
    dob!: string;
    idDocumentUrl!: string;
    addressProofUrl!: string;
    status!: string;
    user!: any;
  },
}));

jest.mock('../kyc/enums/kyc-status.enum', () => ({
  KycStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
  },
}));

jest.mock('../partner/partner.service', () => ({
  PartnerService: class PartnerService {},
}));

jest.mock('../investor/investor.service', () => ({
  InvestorService: class InvestorService {},
}));

jest.mock('../storage/storage.service', () => ({
  StorageService: class StorageService {},
}));

jest.mock('../wallet/wallet.service', () => ({
  WalletService: class WalletService {},
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

import { UserService } from './user.service';
import { UserRole } from './enums/user-role.enum';
import { KycStatus } from '../kyc/enums/kyc-status.enum';

describe('UserService', () => {
  let service: UserService;
  let mockUserRepo: any;
  let mockJwtService: any;
  let mockDataSource: any;
  let mockPartnerService: any;
  let mockInvestorService: any;
  let mockStorageService: any;
  let mockNotificationOrchestrator: any;
  let mockWalletService: any;
  let mockTxManager: any;
  let mockRes: any;
  let mockSendMail: jest.Mock;
  const originalEnv = process.env;

  const walletA = '0x1111111111111111111111111111111111111111';
  const walletB = '0x2222222222222222222222222222222222222222';

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      SMTP_USER: 'mailer@remzik.io',
      SMTP_PASS: 'smtp-secret',
      SMTP_HOST: 'smtp.remzik.io',
      SMTP_PORT: '465',
    };

    mockSendMail = jest.fn().mockResolvedValue({ messageId: 'msg-100' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: mockSendMail,
    });

    mockTxManager = {
      create: jest.fn((_entity, data) => ({ id: 'u-tx-1', ...data })),
      save: jest.fn(async (obj) => ({ id: obj.id || 'saved-tx-1', ...obj })),
    };

    mockUserRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => ({ id: u.id || 'u-1', ...u })),
    };

    mockJwtService = {
      sign: jest.fn(() => 'signed-jwt-token'),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) => cb(mockTxManager)),
    };

    mockPartnerService = {
      createProfile: jest.fn().mockResolvedValue({ id: 'p-1' }),
    };

    mockInvestorService = {
      createProfile: jest.fn().mockResolvedValue({ id: 'inv-1' }),
    };

    mockStorageService = {
      uploadFile: jest
        .fn()
        .mockResolvedValueOnce('https://s3.example.com/kyc/ids/id.png')
        .mockResolvedValueOnce('https://s3.example.com/kyc/address/addr.pdf'),
      deleteFile: jest.fn().mockResolvedValue(undefined),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    mockWalletService = {
      getOrCreateWallet: jest.fn().mockResolvedValue({ id: 'w-1' }),
    };

    mockRes = {
      cookie: jest.fn(),
    };

    service = new UserService(
      mockUserRepo,
      mockJwtService,
      mockDataSource,
      mockPartnerService,
      mockInvestorService,
      mockStorageService,
      mockNotificationOrchestrator,
      mockWalletService,
    );
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('registerWithKyc & register', () => {
    it('rejects ADMIN role or duplicate email/phone in registerWithKyc', async () => {
      await expect(
        service.registerWithKyc(
          {
            email: 'admin@remzik.io',
            phone: '+966500000000',
            password: 'secret',
            name: 'Admin',
            role: UserRole.ADMIN,
          } as any,
          {},
          mockRes,
        ),
      ).rejects.toThrow(/Unauthorized role selection/);

      mockUserRepo.findOne.mockResolvedValueOnce({ id: 'existing-u' });
      await expect(
        service.registerWithKyc(
          {
            email: 'faisal@remzik.io',
            phone: '+966500000000',
            password: 'secret',
            name: 'Faisal',
            role: UserRole.INVESTOR,
          } as any,
          {},
          mockRes,
        ),
      ).rejects.toThrow(/Email or Phone number already exists/);
    });

    it('creates user, wallet, investor profile, and PENDING KYC in registerWithKyc and sets cookie', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      const dto: any = {
        email: 'Faisal@Remzik.io ',
        phone: ' +966551234567 ',
        password: 'Password123!',
        name: ' Muhammad Faisal ',
        role: UserRole.INVESTOR,
        fullName: 'Muhammad Faisal',
        dob: '1998-05-10',
      };
      const files = {
        idDocument: [{ originalname: 'id.png' }],
        addressProof: [{ originalname: 'addr.pdf' }],
      };

      const res = await service.registerWithKyc(dto, files, mockRes);

      expect(bcrypt.hash).toHaveBeenCalledWith('Password123!', 10);
      expect(mockWalletService.getOrCreateWallet).toHaveBeenCalledWith(
        'u-tx-1',
        mockTxManager,
      );
      expect(mockInvestorService.createProfile).toHaveBeenCalledWith(
        'u-tx-1',
        mockTxManager,
      );
      expect(mockTxManager.save).toHaveBeenCalledWith(
        expect.objectContaining({
          fullName: 'Muhammad Faisal',
          idDocumentUrl: 'https://s3.example.com/kyc/ids/id.png',
          addressProofUrl: 'https://s3.example.com/kyc/address/addr.pdf',
          status: KycStatus.PENDING,
        }),
      );
      expect(mockRes.cookie).toHaveBeenCalledWith(
        'accessToken',
        'signed-jwt-token',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax' }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-tx-1',
        'user.registered',
        expect.any(Object),
      );
      expect(res).toEqual({
        message: 'Account and KYC submitted successfully',
        user: {
          id: 'u-tx-1',
          email: 'faisal@remzik.io',
          role: UserRole.INVESTOR,
        },
      });
    });

    it('cleans up uploaded S3 files and throws InternalServerErrorException when transaction fails', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);
      mockDataSource.transaction.mockRejectedValueOnce(
        new Error('DB deadlock'),
      );
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      await expect(
        service.registerWithKyc(
          {
            email: 'faisal@remzik.io',
            phone: '+966551234567',
            password: 'Password123!',
            name: 'Muhammad Faisal',
            role: UserRole.PARTNER,
          } as any,
          {
            idDocument: [{ originalname: 'id.png' }],
            addressProof: [{ originalname: 'addr.pdf' }],
          },
          mockRes,
        ),
      ).rejects.toThrow(/Registration failed. Storage cleaned up./);

      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        'https://s3.example.com/kyc/ids/id.png',
      );
      expect(mockStorageService.deleteFile).toHaveBeenCalledWith(
        'https://s3.example.com/kyc/address/addr.pdf',
      );
      errorSpy.mockRestore();
    });

    it('creates PARTNER profile during register and sets cookie', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      const res = await service.register(
        {
          email: 'partner@remzik.io',
          phone: '+966559998877',
          password: 'Password123!',
          name: 'Peshawari Partner',
          role: UserRole.PARTNER,
        } as any,
        mockRes,
      );

      expect(mockPartnerService.createProfile).toHaveBeenCalledWith(
        'u-tx-1',
        { companyName: 'Remzik Partner' },
        mockTxManager,
      );
      expect(res.user).toEqual({
        id: 'u-tx-1',
        email: 'partner@remzik.io',
        role: UserRole.PARTNER,
      });
    });
  });

  describe('validateUser, syncWalletAddress, and changePassword', () => {
    it('validates credentials and rejects missing, inactive, or wrong-password users', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);
      await expect(
        service.validateUser('none@remzik.io', 'pass'),
      ).rejects.toThrow(UnauthorizedException);

      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        email: 'u@remzik.io',
        password: 'hashed:pass',
        isActive: false,
      });
      await expect(service.validateUser('u@remzik.io', 'pass')).rejects.toThrow(
        /Account is deactivated/,
      );

      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        email: 'u@remzik.io',
        password: 'hashed:pass',
        isActive: true,
      });
      await expect(
        service.validateUser('u@remzik.io', 'wrong'),
      ).rejects.toThrow(UnauthorizedException);

      const validUser = {
        id: 'u-1',
        email: 'u@remzik.io',
        password: 'hashed:pass',
        isActive: true,
      };
      mockUserRepo.findOne.mockResolvedValueOnce(validUser);
      await expect(service.validateUser(' U@remzik.io ', 'pass')).resolves.toBe(
        validUser,
      );
    });

    it('rejects wallet sync when address belongs to another user, otherwise saves and notifies', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({ id: 'u-1' });
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-other',
        walletAddress: walletA,
      });

      await expect(
        service.syncWalletAddress('u-1', walletA, 'did:privy:1'),
      ).rejects.toThrow(/already linked to another account/);

      mockUserRepo.findOne.mockResolvedValueOnce({ id: 'u-1' });
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      const synced = await service.syncWalletAddress(
        'u-1',
        walletB,
        'did:privy:2',
      );
      expect(synced.walletAddress).toBe(walletB);
      expect(synced.privyUserId).toBe('did:privy:2');
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'user.wallet_linked',
        expect.any(Object),
      );
    });

    it('checks old password and updates hashed password in changePassword', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        password: 'hashed:oldPass',
      });
      await expect(
        service.changePassword('u-1', {
          oldPassword: 'wrongOldPassword',
          newPassword: 'newPass123',
        } as any),
      ).rejects.toThrow(/Incorrect current password/);

      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        password: 'hashed:oldPass',
      });
      const res = await service.changePassword('u-1', {
        oldPassword: 'oldPass',
        newPassword: 'newPass123',
      } as any);

      expect(res).toEqual({
        success: true,
        message: 'Password updated successfully',
      });
      expect(mockUserRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ password: 'hashed:newPass123' }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'auth.password_changed',
        expect.any(Object),
      );
    });
  });

  describe('forgotPassword & resetPassword', () => {
    it('generates hashed reset token, sends email & notification on forgotPassword, and resets password on valid token', async () => {
      const userObj: any = {
        id: 'u-1',
        email: 'faisal@remzik.io',
        password: 'hashed:oldPass',
      };
      mockUserRepo.findOne.mockResolvedValueOnce(userObj);

      const forgotRes = await service.forgotPassword(' Faisal@Remzik.io ');
      expect(forgotRes.success).toBe(true);
      expect(typeof userObj.resetPasswordToken).toBe('string');
      expect(userObj.resetPasswordExpires).toBeInstanceOf(Date);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'faisal@remzik.io' }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'auth.forgot_password',
        expect.any(Object),
      );

      const rawCode = '654321';
      userObj.resetPasswordToken = createHash('sha256')
        .update(rawCode)
        .digest('hex');
      userObj.resetPasswordExpires = new Date(Date.now() + 10 * 60 * 1000);
      mockUserRepo.findOne.mockResolvedValueOnce(userObj);

      const resetRes = await service.resetPassword(
        'faisal@remzik.io',
        rawCode,
        'BrandNewPass1!',
      );
      expect(resetRes).toEqual({
        success: true,
        message: 'Password reset successfully.',
      });
      expect(userObj.password).toBe('hashed:BrandNewPass1!');
      expect(userObj.resetPasswordToken).toBeUndefined();
      expect(userObj.resetPasswordExpires).toBeUndefined();
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'auth.password_reset_success',
        expect.any(Object),
      );
    });

    it('rejects invalid or expired token on resetPassword', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        email: 'faisal@remzik.io',
        resetPasswordToken: createHash('sha256').update('111111').digest('hex'),
        resetPasswordExpires: new Date(Date.now() - 1000),
      });

      await expect(
        service.resetPassword('faisal@remzik.io', '111111', 'NewPass1!'),
      ).rejects.toThrow(/Invalid or expired verification code/);
    });
  });
});
