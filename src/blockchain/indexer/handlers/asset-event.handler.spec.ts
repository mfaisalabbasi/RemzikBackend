jest.mock('../../../asset/enums/asset-status.enum', () => ({
  AssetStatus: { APPROVED: 'APPROVED', PENDING: 'PENDING' },
}));

jest.mock('../../../asset/investment-product.entity', () => ({
  InvestmentProduct: class InvestmentProduct {},
}));

import { AssetEventHandler } from './asset.handler';

describe('AssetEventHandler', () => {
  let handler: AssetEventHandler;
  let mockDataSource: any;
  let mockProductRepo: any;

  const tokenAddr = '0x4444444444444444444444444444444444444444';
  const treasuryAddr = '0x1111111111111111111111111111111111111111';
  const govAddr = '0x5555555555555555555555555555555555555555';
  const txHash =
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  beforeEach(() => {
    mockProductRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (p) => p),
    };

    mockDataSource = {
      getRepository: jest.fn(() => mockProductRepo),
    };

    handler = new AssetEventHandler(mockDataSource);
  });

  it('syncs token, treasury, and governance addresses onto a matching product tranche', async () => {
    const product: any = {
      id: 'prod-1',
      productName: 'Al Hamdaniyah Tranche A',
      tokenAddress: null,
      treasuryAddress: null,
      governanceAddress: null,
      asset: { title: 'Al Hamdaniyah Tranche A', status: 'APPROVED' },
    };
    mockProductRepo.findOne.mockResolvedValueOnce(product);

    await handler.handleAssetPodDeployed(
      tokenAddr,
      treasuryAddr,
      govAddr,
      'Al Hamdaniyah Tranche A',
      txHash,
    );

    expect(product.tokenAddress).toBe(tokenAddr);
    expect(product.treasuryAddress).toBe(treasuryAddr);
    expect(product.governanceAddress).toBe(govAddr);
    expect(mockProductRepo.save).toHaveBeenCalledWith(product);
  });

  it('skips saving when product pod addresses are already in sync', async () => {
    const product: any = {
      id: 'prod-1',
      productName: 'Synced Tranche',
      tokenAddress: tokenAddr,
      treasuryAddress: treasuryAddr,
      governanceAddress: govAddr,
      asset: { title: 'Synced Tranche', status: 'APPROVED' },
    };
    mockProductRepo.findOne.mockResolvedValueOnce(product);

    await handler.handleAssetPodDeployed(
      tokenAddr,
      treasuryAddr,
      govAddr,
      'Synced Tranche',
      txHash,
    );

    expect(mockProductRepo.save).not.toHaveBeenCalled();
  });

  it('falls back to oldest un-tokenized product on an APPROVED asset when exact match is absent', async () => {
    const fallbackProduct: any = {
      id: 'prod-fallback',
      productName: 'Tranche 1',
      tokenAddress: null,
      asset: { title: 'Jeddah Tower', status: 'APPROVED' },
    };
    mockProductRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(fallbackProduct);

    await handler.handleAssetPodDeployed(
      tokenAddr,
      treasuryAddr,
      govAddr,
      'Unmatched Name',
      txHash,
    );

    expect(fallbackProduct.tokenAddress).toBe(tokenAddr);
    expect(mockProductRepo.save).toHaveBeenCalledWith(fallbackProduct);
  });

  it('returns cleanly when no matching or fallback product exists', async () => {
    mockProductRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null);

    await expect(
      handler.handleAssetPodDeployed(
        tokenAddr,
        treasuryAddr,
        govAddr,
        'Missing Asset',
        txHash,
      ),
    ).resolves.toBeUndefined();
    expect(mockProductRepo.save).not.toHaveBeenCalled();
  });
});
