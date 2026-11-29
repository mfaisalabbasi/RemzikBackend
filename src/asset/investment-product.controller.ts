import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';
import { InvestmentProductService } from './investment-product.service';
import { CreateInvestmentProductDto } from './dto/create-investment-product.dto';
import { UpdateProductReviewDto } from './dto/update-product-review.dto';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller()
export class InvestmentProductController {
  constructor(private readonly productService: InvestmentProductService) {}

  private extractOrgId(
    headers?: Record<string, string | string[] | undefined>,
  ): string | undefined {
    const raw = headers?.['x-organization-id'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  @Post('assets/:assetId/products')
  @Roles(UserRole.PARTNER)
  createProduct(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('assetId') assetId: string,
    @Body() dto: CreateInvestmentProductDto,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.productService.createProductForAsset(
      userId,
      assetId,
      dto,
      this.extractOrgId(headers),
    );
  }

  @Get('products/partner')
  @Roles(UserRole.PARTNER)
  getPartnerProducts(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.productService.getPartnerProducts(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('assets/:assetId/products')
  getProductsByAsset(@Param('assetId') assetId: string) {
    return this.productService.getProductsByAsset(assetId);
  }

  @Patch('products/:productId/reviews')
  @Roles(UserRole.ADMIN)
  updateReviews(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('productId') productId: string,
    @Body() dto: UpdateProductReviewDto,
  ) {
    const actorUserId = req.user?.userId || req.user?.id;
    return this.productService.updateProductReviews(
      productId,
      dto,
      actorUserId,
      this.extractOrgId(headers),
    );
  }
}
