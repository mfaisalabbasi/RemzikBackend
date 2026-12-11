import {
  Controller,
  Post,
  Patch,
  Get,
  Body,
  Param,
  Req,
  Headers,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
  BadRequestException,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AssetService } from './asset.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from '../user/enums/user-role.enum';
import { CreateAssetDto } from './dto/create-asset.dto';
import { UpdateAssetStatusDto } from './dto/update-asset.dto';
import { KycGuard } from 'src/auth/guards/kyc.guard';
import { VerifiedPartnerOnboardingGuard } from './guards/verified-partner-onboarding.guard';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('assets')
export class AssetController {
  constructor(private readonly assetService: AssetService) {}

  private extractOrgId(
    headers?: Record<string, string | string[] | undefined>,
  ): string | undefined {
    const raw = headers?.['x-organization-id'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  @Post()
  @UseGuards(KycGuard, VerifiedPartnerOnboardingGuard)
  @Roles(UserRole.PARTNER)
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'galleryImages', maxCount: 10 },
        { name: 'legalDocuments', maxCount: 10 },
        { name: 'financialDocuments', maxCount: 10 },
        { name: 'otherDocuments', maxCount: 10 },
      ],
      {
        storage: memoryStorage(),
        limits: { fileSize: 5 * 1024 * 1024 },
      },
    ),
  )
  create(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() dto: CreateAssetDto,
    @UploadedFiles() files,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.createAsset(
      userId,
      dto,
      files || {},
      this.extractOrgId(headers),
    );
  }

  @Patch(':id/status')
  @Roles(UserRole.ADMIN)
  updateStatus(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('id') id: string,
    @Body() dto: UpdateAssetStatusDto,
  ) {
    const actorUserId = req.user?.userId || req.user?.id;
    const requestedOrgId = this.extractOrgId(headers);
    if (dto.status === 'APPROVED')
      return this.assetService.approve(id, actorUserId, requestedOrgId);
    if (dto.status === 'REJECTED')
      return this.assetService.reject(
        id,
        dto.reason || '',
        actorUserId,
        requestedOrgId,
      );
    if (dto.status === 'FREEZ')
      return this.assetService.freeze(id, actorUserId, requestedOrgId);
    throw new BadRequestException('Invalid status');
  }

  // --- STATIC PARTNER ROUTES (Placed safely above dynamic :id routes) ---

  @Get('partner/assets')
  @Roles(UserRole.PARTNER)
  getPartnerAssets(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getAssetsByPartner(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/investors')
  @Roles(UserRole.PARTNER)
  getPartnerInvestors(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerInvestors(
      userId,
      undefined,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/withdrawals')
  @Roles(UserRole.PARTNER)
  getWithdrawals(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerWithdrawals(
      userId,
      undefined,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/recent-activity')
  @Roles(UserRole.PARTNER)
  getRecentActivity(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getRecentActivity(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/kpi')
  @Roles(UserRole.PARTNER)
  getPartnerKPI(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerKPI(userId, this.extractOrgId(headers));
  }

  @Get('partner/live-funding')
  @Roles(UserRole.PARTNER)
  getLiveFunding(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerLiveFunding(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/performance')
  @Roles(UserRole.PARTNER)
  getPerformance(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerPerformance(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/funding-table')
  @Roles(UserRole.PARTNER)
  getFundingTable(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerFundingTable(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/funding')
  @Roles(UserRole.PARTNER)
  getPartnerFunding(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerFunding(
      userId,
      undefined,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/distributions')
  @Roles(UserRole.PARTNER)
  getPartnerDistributions(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerDistributions(
      userId,
      this.extractOrgId(headers),
    );
  }

  @Get('partner/documents')
  @Roles(UserRole.PARTNER)
  getPartnerDocuments(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const userId = req.user.userId || req.user.id;
    return this.assetService.getPartnerDocuments(
      userId,
      this.extractOrgId(headers),
    );
  }

  // --- GENERAL PUBLIC ENDPOINT ---

  @Get()
  getApproved() {
    return this.assetService.getApprovedAssets();
  }

  // --- DYNAMIC PARAMETER ENDPOINT (Must always be last to prevent route capture conflicts) ---

  @Get(':id')
  getAsset(
    @Req() req,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('id') id: string,
  ) {
    const userId = req.user?.userId || req.user?.id;
    const isAdmin = req.user?.role === UserRole.ADMIN;
    return this.assetService.getAssetById(
      id,
      userId,
      isAdmin,
      this.extractOrgId(headers),
    );
  }
}
