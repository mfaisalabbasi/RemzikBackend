import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { KycGuard } from 'src/auth/guards/kyc.guard';
import { VerifiedPartnerOnboardingGuard } from './guards/verified-partner-onboarding.guard';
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

  private extractUserId(req: any): string {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    if (!userId) {
      throw new UnauthorizedException('Authenticated user not found.');
    }
    return userId;
  }

  @Post('assets/:assetId/products')
  @UseGuards(KycGuard, VerifiedPartnerOnboardingGuard)
  @Roles(UserRole.PARTNER)
  createProduct(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('assetId') assetId: string,
    @Body() dto: CreateInvestmentProductDto,
  ) {
    const userId = this.extractUserId(req);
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
    const userId = this.extractUserId(req);
    return this.productService.getPartnerProducts(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('assets/:assetId/products')
  getProductsByAsset(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('assetId') assetId: string,
  ) {
    const userId = req.user?.userId || req.user?.sub || req.user?.id;
    const isAdmin = req.user?.role === UserRole.ADMIN;
    return this.productService.getProductsByAsset(
      assetId,
      userId,
      isAdmin,
      this.extractOrgId(headers),
    );
  }

  @Patch('products/:productId/reviews')
  @Roles(UserRole.ADMIN)
  updateReviews(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('productId') productId: string,
    @Body() dto: UpdateProductReviewDto,
  ) {
    const actorUserId = this.extractUserId(req);
    return this.productService.updateProductReviews(
      productId,
      dto,
      actorUserId,
      this.extractOrgId(headers),
    );
  }
}
