jest.mock('./user.service', () => ({
  UserService: class UserService {},
}));

jest.mock('src/auth/guards/jwt.gaurd', () => ({
  JwtAuthGuard: class JwtAuthGuard {},
}));

import { UserController } from './user.controller';

describe('UserController', () => {
  let controller: UserController;
  let mockUserService: any;
  let mockRes: any;

  const walletAddress = '0x1111111111111111111111111111111111111111';

  beforeEach(() => {
    jest.clearAllMocks();

    mockUserService = {
      register: jest.fn().mockResolvedValue({
        message: 'User created successfully',
        user: { id: 'u-1', email: 'faisal@remzik.io', role: 'INVESTOR' },
      }),
      registerWithKyc: jest.fn().mockResolvedValue({
        message: 'Account and KYC submitted successfully',
        user: { id: 'u-2', email: 'kyc@remzik.io', role: 'PARTNER' },
      }),
      syncWalletAddress: jest.fn().mockResolvedValue({
        message:
          'Cryptographic wallet and Privy identity anchored to profile successfully',
        walletAddress,
        privyUserId: 'did:privy:1',
      }),
      updateFcmToken: jest.fn().mockResolvedValue({
        message: 'FCM token updated successfully',
      }),
      changePassword: jest.fn().mockResolvedValue({
        success: true,
        message: 'Password updated successfully',
      }),
      forgotPassword: jest.fn().mockResolvedValue({
        success: true,
        message: 'If an account exists, a reset code has been sent.',
      }),
      resetPassword: jest.fn().mockResolvedValue({
        success: true,
        message: 'Password reset successfully.',
      }),
    };

    mockRes = {
      cookie: jest.fn(),
    };

    controller = new UserController(mockUserService);
  });

  it('delegates signup and registerWithKyc with passthrough Response and files', async () => {
    const signupDto: any = {
      email: 'faisal@remzik.io',
      password: 'Password123!',
      name: 'Muhammad Faisal',
      phone: '+966551234567',
    };

    const signupResult = await controller.register(signupDto, mockRes);
    expect(mockUserService.register).toHaveBeenCalledWith(signupDto, mockRes);
    expect(signupResult.user.id).toBe('u-1');

    const kycDto: any = {
      ...signupDto,
      role: 'PARTNER',
      fullName: 'Muhammad Faisal',
      dob: '1998-05-10',
    };
    const files = {
      idDocument: [{ originalname: 'id.png' } as any],
      addressProof: [{ originalname: 'addr.pdf' } as any],
    };

    const kycResult = await controller.registerWithKyc(kycDto, files, mockRes);
    expect(mockUserService.registerWithKyc).toHaveBeenCalledWith(
      kycDto,
      files,
      mockRes,
    );
    expect(kycResult.user.id).toBe('u-2');
  });

  it('delegates syncWallet using req.user.userId', async () => {
    const req: any = { user: { userId: 'u-1', sub: 'sub-fallback' } };
    const dto: any = { walletAddress, privyUserId: 'did:privy:1' };

    const res = await controller.syncWallet(dto, req);
    expect(mockUserService.syncWalletAddress).toHaveBeenCalledWith(
      'u-1',
      walletAddress,
      'did:privy:1',
    );
    expect(res.walletAddress).toBe(walletAddress);
  });

  it('delegates updateFcmToken and changePassword using userId or sub fallback', async () => {
    const reqWithUserId: any = { user: { userId: 'u-10' } };
    await controller.updateFcmToken(
      { fcmToken: 'fcm-tok-1' } as any,
      reqWithUserId,
    );
    expect(mockUserService.updateFcmToken).toHaveBeenCalledWith(
      'u-10',
      'fcm-tok-1',
    );

    const reqWithSubOnly: any = { user: { sub: 'u-sub-20' } };
    await controller.changePassword(
      { oldPassword: 'old', newPassword: 'new' } as any,
      reqWithSubOnly,
    );
    expect(mockUserService.changePassword).toHaveBeenCalledWith('u-sub-20', {
      oldPassword: 'old',
      newPassword: 'new',
    });
  });

  it('delegates forgotPassword and resetPassword without requiring auth', async () => {
    await controller.forgotPassword({ email: 'faisal@remzik.io' } as any);
    expect(mockUserService.forgotPassword).toHaveBeenCalledWith(
      'faisal@remzik.io',
    );

    await controller.resetPassword({
      email: 'faisal@remzik.io',
      token: '123456',
      newPassword: 'NewPassword1!',
    } as any);
    expect(mockUserService.resetPassword).toHaveBeenCalledWith(
      'faisal@remzik.io',
      '123456',
      'NewPassword1!',
    );
  });
});
