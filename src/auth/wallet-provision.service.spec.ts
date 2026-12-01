import {
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

const mockGetUser = jest.fn();
const mockGetByEmailAddress = jest.fn();
const mockCreateUser = jest.fn();
const mockCreateWallet = jest.fn();

jest.mock('@privy-io/node', () => ({
  PrivyClient: jest.fn().mockImplementation(() => ({
    users: () => ({
      _get: mockGetUser,
      getByEmailAddress: mockGetByEmailAddress,
      create: mockCreateUser,
    }),
    wallets: () => ({
      create: mockCreateWallet,
    }),
  })),
}));

import { WalletProvisionService } from './wallet-provision.service';

describe('WalletProvisionService', () => {
  let service: WalletProvisionService;
  let mockUserRepo: any;

  const userId = 'user-101';
  const validAddrLower = '0x5aafe43c368716456e2f3be0ac34826e12300309';
  const validAddrChecksum = '0x5AAFe43C368716456e2F3Be0AC34826e12300309';
  const otherAddr = '0x1234567890abcdef1234567890abcdef12345678';

  beforeEach(() => {
    jest.clearAllMocks();

    mockUserRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => u),
    };

    service = new WalletProvisionService(mockUserRepo);
  });

  describe('provisionMobileWallet', () => {
    it('throws UnauthorizedException when user is not found', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      await expect(service.provisionMobileWallet(userId)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('reuses existing Ethereum wallet from Privy linked_accounts and syncs checksummed address', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        email: 'faisal@example.com',
        privyUserId: 'privy-1',
        walletAddress: null,
      });

      mockGetUser.mockResolvedValueOnce({
        id: 'privy-1',
        linked_accounts: [
          {
            type: 'embedded',
            chain_type: 'ethereum',
            address: validAddrLower,
          },
        ],
      });

      const res = await service.provisionMobileWallet(userId);

      expect(res).toEqual({
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-1',
      });
      expect(mockCreateWallet).not.toHaveBeenCalled();
      expect(mockUserRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          walletAddress: validAddrChecksum,
          privyUserId: 'privy-1',
        }),
      );
    });

    it('creates a Privy user and wallet when user has no Privy ID or email match', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        email: 'newuser@example.com',
        privyUserId: null,
        walletAddress: null,
      });

      mockGetByEmailAddress.mockRejectedValueOnce(new Error('Not found'));
      mockCreateUser.mockResolvedValueOnce({
        id: 'privy-new',
        linked_accounts: [],
      });
      mockCreateWallet.mockResolvedValueOnce({
        address: validAddrLower,
      });

      const res = await service.provisionMobileWallet(userId);

      expect(mockCreateUser).toHaveBeenCalledWith({
        linked_accounts: [{ type: 'email', address: 'newuser@example.com' }],
        wallets: [{ chain_type: 'ethereum' }],
      });
      expect(mockCreateWallet).toHaveBeenCalledWith({
        chain_type: 'ethereum',
        owner: { user_id: 'privy-new' },
      });
      expect(res).toEqual({
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-new',
      });
    });

    it('wraps Privy errors in InternalServerErrorException', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        email: 'faisal@example.com',
        privyUserId: null,
        walletAddress: null,
      });
      mockGetByEmailAddress.mockRejectedValueOnce(new Error('Privy down'));
      mockCreateUser.mockRejectedValueOnce(new Error('Privy create failed'));

      await expect(service.provisionMobileWallet(userId)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });

  describe('syncPrivyWallet', () => {
    it('throws NotFoundException when user does not exist', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.syncPrivyWallet(userId, validAddrLower, 'privy-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException for invalid wallet address', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({ id: userId });

      await expect(
        service.syncPrivyWallet(userId, 'not-an-address', 'privy-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('anchors first-time wallet when user has no walletAddress', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        walletAddress: null,
        privyUserId: null,
      });

      const res = await service.syncPrivyWallet(
        userId,
        validAddrLower,
        'privy-1',
      );

      expect(res).toEqual({
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-1',
      });
      expect(mockUserRepo.save).toHaveBeenCalled();
    });

    it('blocks overwriting an existing wallet address and returns the whitelisted address', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-1',
      });

      const res = await service.syncPrivyWallet(userId, otherAddr, 'privy-2');

      expect(res.walletAddress).toBe(validAddrChecksum);
      expect(mockUserRepo.save).not.toHaveBeenCalled();
    });

    it('updates privyUserId when matching the existing wallet address', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: userId,
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-old',
      });

      const res = await service.syncPrivyWallet(
        userId,
        validAddrLower,
        'privy-updated',
      );

      expect(res).toEqual({
        walletAddress: validAddrChecksum,
        privyUserId: 'privy-updated',
      });
      expect(mockUserRepo.save).toHaveBeenCalled();
    });
  });
});
