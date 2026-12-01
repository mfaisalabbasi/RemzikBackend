import * as crypto from 'crypto';
import { UnauthorizedException } from '@nestjs/common';

jest.mock('uuid', () => ({
  v4: jest.fn(() => 'mock-uuid-1234'),
}));

jest.mock('@privy-io/node', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({
    users: () => ({
      _get: jest.fn(),
      getByEmailAddress: jest.fn(),
      create: jest.fn(),
    }),
    wallets: () => ({
      create: jest.fn(),
    }),
  })),
}));

import { AuthService } from './auth.service';

describe('AuthService', () => {
  let service: AuthService;
  let mockUserService: any;
  let mockJwtService: any;
  let mockWalletProvisionService: any;
  let mockUserRepository: any;
  let mockNotificationOrchestrator: any;

  let publicKeyPem: string;
  let privateKeyPem: string;

  beforeAll(() => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    publicKeyPem = pair.publicKey;
    privateKeyPem = pair.privateKey;
  });

  beforeEach(() => {
    process.env.PRIVY_PRIVATE_KEY = privateKeyPem;
    process.env.PRIVY_APP_ID = 'remzik-app-test';
    process.env.PRIVY_KEY_ID = 'test-kid-1';

    mockUserService = {
      validateUser: jest.fn(),
    };

    mockJwtService = {
      sign: jest.fn(() => 'signed-jwt-token'),
    };

    mockWalletProvisionService = {
      provisionMobileWallet: jest.fn().mockResolvedValue({
        privyUserId: 'privy-user-1',
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
      }),
    };

    mockUserRepository = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => u),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new AuthService(
      mockUserService,
      mockJwtService,
      mockWalletProvisionService,
      mockUserRepository,
      mockNotificationOrchestrator,
    );
  });

  describe('login', () => {
    it('throws UnauthorizedException for invalid credentials', async () => {
      mockUserService.validateUser.mockResolvedValueOnce(null);

      await expect(
        service.login('bad@example.com', 'wrongpass'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('signs JWT, sends login notification, and returns user payload', async () => {
      const mockUser: any = {
        id: 'u-1',
        name: 'Faisal',
        email: 'faisal@example.com',
        phone: '+966500000000',
        role: 'PARTNER',
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        isVerified: true,
        isActive: true,
        kyc: { status: 'APPROVED' },
      };
      mockUserService.validateUser.mockResolvedValueOnce(mockUser);

      const res = await service.login('faisal@example.com', 'secret');

      expect(mockJwtService.sign).toHaveBeenCalledWith({
        userId: 'u-1',
        sub: 'u-1',
        role: 'PARTNER',
        isActive: true,
      });
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-1',
        'auth.login',
        expect.objectContaining({ title: 'New Login Detected' }),
      );
      expect(res).toEqual({
        accessToken: 'signed-jwt-token',
        user: {
          id: 'u-1',
          name: 'Faisal',
          email: 'faisal@example.com',
          phone: '+966500000000',
          role: 'PARTNER',
          walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
          isVerified: true,
          kyc: { status: 'APPROVED' },
        },
      });
    });
  });

  describe('generatePrivyToken', () => {
    it('throws UnauthorizedException when user does not exist', async () => {
      mockUserRepository.findOne.mockResolvedValueOnce(null);

      await expect(service.generatePrivyToken('missing-user')).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('auto-provisions missing wallet, saves user, notifies, and returns RS256 JWT + walletAddress', async () => {
      mockUserRepository.findOne.mockResolvedValueOnce({
        id: 'u-2',
        privyUserId: null,
        walletAddress: null,
      });

      const res = await service.generatePrivyToken('u-2');

      expect(
        mockWalletProvisionService.provisionMobileWallet,
      ).toHaveBeenCalledWith('u-2');
      expect(mockUserRepository.save).toHaveBeenCalled();
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'u-2',
        'auth.wallet_provisioned',
        expect.objectContaining({
          walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        }),
      );
      expect(res.walletAddress).toBe(
        '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
      );

      const parts = res.token.split('.');
      expect(parts).toHaveLength(3);
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(`${parts[0]}.${parts[1]}`);
      const sigBase64 = parts[2].replace(/-/g, '+').replace(/_/g, '/');
      expect(verifier.verify(publicKeyPem, sigBase64, 'base64')).toBe(true);
    });
  });
});
