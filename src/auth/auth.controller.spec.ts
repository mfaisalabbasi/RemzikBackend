import * as crypto from 'crypto';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';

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

import { AuthController } from './auth.controller';

describe('AuthController', () => {
  let controller: AuthController;
  let mockAuthService: any;
  let mockUserService: any;
  let mockWalletProvisionService: any;

  beforeEach(() => {
    mockAuthService = {
      login: jest.fn().mockResolvedValue({
        accessToken: 'jwt-123',
        user: { id: 'u-1', email: 'faisal@example.com' },
      }),
      generatePrivyToken: jest.fn().mockResolvedValue({
        token: 'privy-custom-jwt',
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
      }),
    };

    mockUserService = {
      getMe: jest.fn(),
    };

    mockWalletProvisionService = {
      syncPrivyWallet: jest.fn().mockResolvedValue({
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        privyUserId: 'privy-1',
      }),
      provisionMobileWallet: jest.fn().mockResolvedValue({
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        privyUserId: 'privy-1',
      }),
    };

    controller = new AuthController(
      mockAuthService,
      mockUserService,
      mockWalletProvisionService,
    );
  });

  describe('getJwks', () => {
    it('exports RSA public key as JWK with RS256 and kid', () => {
      const { publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      process.env.PRIVY_PUBLIC_KEY = publicKey;
      process.env.PRIVY_KEY_ID = 'remzik-key-2026';

      const jwks = controller.getJwks();
      expect(jwks.keys).toHaveLength(1);
      expect(jwks.keys[0]).toMatchObject({
        kty: 'RSA',
        alg: 'RS256',
        use: 'sig',
        kid: 'remzik-key-2026',
      });
      expect(jwks.keys[0].n).toBeTruthy();
      expect(jwks.keys[0].e).toBeTruthy();
    });
  });

  describe('login & logout', () => {
    it('sets accessToken cookie on login and returns token + user', async () => {
      const res: any = { cookie: jest.fn(), clearCookie: jest.fn() };

      const body = await controller.login(
        { email: 'faisal@example.com', password: 'pw' } as any,
        res,
      );

      expect(res.cookie).toHaveBeenCalledWith(
        'accessToken',
        'jwt-123',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }),
      );
      expect(body).toEqual({
        accessToken: 'jwt-123',
        user: { id: 'u-1', email: 'faisal@example.com' },
        message: 'Login successful',
      });
    });

    it('clears accessToken cookie on logout', () => {
      const res: any = { clearCookie: jest.fn() };
      const body = controller.logout(res);

      expect(res.clearCookie).toHaveBeenCalledWith(
        'accessToken',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }),
      );
      expect(body).toEqual({ message: 'Logged out successfully' });
    });
  });

  describe('getMe', () => {
    it('throws UnauthorizedException when user profile is missing', async () => {
      mockUserService.getMe.mockResolvedValueOnce(null);

      await expect(
        controller.getMe({ user: { userId: 'ghost' } } as any),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('returns sanitized user profile fields', async () => {
      mockUserService.getMe.mockResolvedValueOnce({
        id: 'u-1',
        name: 'Faisal',
        email: 'faisal@example.com',
        phone: '+966500000000',
        role: 'PARTNER',
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        isVerified: true,
        kyc: { status: 'VERIFIED' },
        passwordHash: 'should-not-leak',
      });

      const profile = await controller.getMe({
        user: { userId: 'u-1' },
      } as any);

      expect(profile).toEqual({
        id: 'u-1',
        name: 'Faisal',
        email: 'faisal@example.com',
        phone: '+966500000000',
        role: 'PARTNER',
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        isVerified: true,
        kyc: { status: 'VERIFIED' },
      });
    });
  });

  describe('syncWallet & provisionWallet', () => {
    it('validates walletAddress and privyUserId in syncWallet', async () => {
      await expect(
        controller.syncWallet({ user: {} } as any, {
          walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
          privyUserId: 'privy-1',
        }),
      ).rejects.toThrow(UnauthorizedException);

      await expect(
        controller.syncWallet({ user: { userId: 'u-1' } } as any, {
          walletAddress: 'invalid-eth',
          privyUserId: 'privy-1',
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        controller.syncWallet({ user: { userId: 'u-1' } } as any, {
          walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
          privyUserId: '',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('syncs valid wallet and provisions mobile wallet', async () => {
      const synced = await controller.syncWallet(
        { user: { userId: 'u-1' } } as any,
        {
          walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
          privyUserId: 'privy-1',
        },
      );
      expect(synced).toEqual({
        success: true,
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        privyUserId: 'privy-1',
      });

      const provisioned = await controller.provisionWallet({
        user: { userId: 'u-1' },
      } as any);
      expect(provisioned).toEqual({
        success: true,
        walletAddress: '0x5AAFe43C368716456e2F3Be0AC34826e12300309',
        privyUserId: 'privy-1',
      });
    });
  });
});
