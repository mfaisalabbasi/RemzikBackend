jest.mock('../../../user/user.entity', () => ({
  User: class User {},
}));

import { IdentityEventHandler } from './identity.handler';

describe('IdentityEventHandler', () => {
  let handler: IdentityEventHandler;
  let mockDataSource: any;
  let mockUserRepo: any;

  const walletAddr = '0x3333333333333333333333333333333333333333';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockUserRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (u) => u),
    };

    mockDataSource = {
      getRepository: jest.fn(() => mockUserRepo),
    };

    handler = new IdentityEventHandler(mockDataSource);
  });

  it('updates user.isVerified when changed and skips when already matching or user missing', async () => {
    mockUserRepo.findOne.mockResolvedValueOnce(null);
    await handler.handleIdentityUpdated(walletAddr, true, txHash);
    expect(mockUserRepo.save).not.toHaveBeenCalled();

    const user: any = {
      id: 'u-1',
      walletAddress: walletAddr,
      isVerified: false,
    };
    mockUserRepo.findOne.mockResolvedValueOnce(user);
    await handler.handleIdentityUpdated(walletAddr, true, txHash);
    expect(user.isVerified).toBe(true);
    expect(mockUserRepo.save).toHaveBeenCalledWith(user);

    mockUserRepo.findOne.mockResolvedValueOnce(user);
    await handler.handleIdentityUpdated(walletAddr, true, txHash);
    expect(mockUserRepo.save).toHaveBeenCalledTimes(1);
  });

  it('updates user.isFrozen when present on user entity', async () => {
    const user: any = {
      id: 'u-1',
      walletAddress: walletAddr,
      isFrozen: false,
    };
    mockUserRepo.findOne.mockResolvedValueOnce(user);

    await handler.handleIdentityFreezeToggled(walletAddr, true, txHash);
    expect(user.isFrozen).toBe(true);
    expect(mockUserRepo.save).toHaveBeenCalledWith(user);
  });
});
