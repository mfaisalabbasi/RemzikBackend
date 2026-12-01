import { Test, TestingModule } from '@nestjs/testing';
import { InvestmentProductController } from './investment-product.controller';
import { InvestmentProductService } from './investment-product.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';

describe('InvestmentProductController', () => {
  let controller: InvestmentProductController;
  let mockProductService: any;

  const orgId = 'org-remzik-01';

  beforeEach(async () => {
    mockProductService = {
      createProductForAsset: jest.fn().mockResolvedValue({ id: 'prod-1' }),
      getPartnerProducts: jest.fn().mockResolvedValue([]),
      getProductsByAsset: jest.fn().mockResolvedValue([]),
      updateProductReviews: jest.fn().mockResolvedValue({ id: 'prod-1' }),
    };

    const allowGuard = { canActivate: jest.fn(() => true) };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [InvestmentProductController],
      providers: [
        { provide: InvestmentProductService, useValue: mockProductService },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allowGuard)
      .overrideGuard(RolesGuard)
      .useValue(allowGuard)
      .compile();

    controller = module.get<InvestmentProductController>(
      InvestmentProductController,
    );
  });

  it('delegates createProduct with userId, assetId, dto, and trimmed x-organization-id header', async () => {
    const req = { user: { id: 'user-fallback' } };
    const headers = { 'x-organization-id': `  ${orgId}  ` };
    const dto: any = { productName: 'Tranche A', targetRaise: 500000 };

    await controller.createProduct(req, headers, 'asset-10', dto);

    expect(mockProductService.createProductForAsset).toHaveBeenCalledWith(
      'user-fallback',
      'asset-10',
      dto,
      orgId,
    );
  });

  it('delegates getPartnerProducts preferring req.user.userId and array header first element', async () => {
    const req = { user: { userId: 'partner-user-1', id: 'user-fallback' } };
    const headers = { 'x-organization-id': [orgId, 'org-other'] };

    await controller.getPartnerProducts(req, headers);

    expect(mockProductService.getPartnerProducts).toHaveBeenCalledWith(
      'partner-user-1',
      orgId,
    );
  });

  it('delegates getProductsByAsset with assetId', async () => {
    await controller.getProductsByAsset('asset-10');
    expect(mockProductService.getProductsByAsset).toHaveBeenCalledWith(
      'asset-10',
    );
  });

  it('delegates updateReviews with productId, dto, actorUserId, and orgId', async () => {
    const req = { user: { userId: 'admin-1' } };
    const headers = { 'x-organization-id': orgId };
    const dto: any = { legalReviewStatus: 'APPROVED' };

    await controller.updateReviews(req, headers, 'prod-55', dto);

    expect(mockProductService.updateProductReviews).toHaveBeenCalledWith(
      'prod-55',
      dto,
      'admin-1',
      orgId,
    );
  });
});
