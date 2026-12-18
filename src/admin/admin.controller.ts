import {
  Controller,
  Post,
  Body,
  UseGuards,
  Req,
  Get,
  Param,
  Patch,
  Query,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { Request } from 'express';
import { AdminService } from './admin.service';
import { AdminActionDto, UpdateAssetPriceDto } from './dto/admin-action.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';
import { UrgentTask } from './interfaces/urgent-task.interface';
import { ComplianceStatus } from './interfaces/compliance-status.interface';
import { LiquidityStats } from './interfaces/liquidity-stats.interface';
import { BroadcastService } from '../broadcast/broadcast.service';
import { CreateBroadcastDto } from '../broadcast/dto/create-broadcast.dto';
import { DistributionService } from 'src/distribution/distribution.service';
import { AdminAction } from 'src/audit/enums/audit-action.enum';
import { OracleService } from 'src/secondary-market/trade/oracle.service';

interface AuthenticatedRequest extends Request {
  user?: {
    userId?: string;
    sub?: string;
    id?: string;
  };
}

function extractActorId(req: AuthenticatedRequest): string {
  const actorId = req.user?.userId || req.user?.sub || req.user?.id;
  if (!actorId) {
    throw new UnauthorizedException('User ID not found in token');
  }
  return actorId;
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly broadcastService: BroadcastService,
    private readonly distributionService: DistributionService,
    private readonly oracleService: OracleService,
  ) {}

  @Get('notifications')
  @Roles(UserRole.INVESTOR, UserRole.PARTNER, UserRole.ADMIN)
  async getUserNotifications(
    @Query('userId') userId?: string,
    @Query('role') role?: string,
  ) {
    return this.broadcastService.getRecent(20, userId, role);
  }

  @Get('urgent-queue')
  @Roles(UserRole.ADMIN)
  async getQueue(): Promise<UrgentTask[]> {
    return this.adminService.getUrgentQueue();
  }

  @Post('partner-action')
  @Roles(UserRole.ADMIN)
  handlePartner(@Body() dto: AdminActionDto, @Req() req: AuthenticatedRequest) {
    return this.adminService.handlePartnerAction(dto, extractActorId(req));
  }

  @Post('asset-action')
  @Roles(UserRole.ADMIN)
  handleAsset(@Body() dto: AdminActionDto, @Req() req: AuthenticatedRequest) {
    return this.adminService.handleAssetAction(dto, extractActorId(req));
  }

  @Post('kyc-action')
  @Roles(UserRole.ADMIN)
  handleKyc(@Body() dto: AdminActionDto, @Req() req: AuthenticatedRequest) {
    return this.adminService.handleKycAction(dto, extractActorId(req));
  }

  @Get('pipeline-snapshot')
  @Roles(UserRole.ADMIN)
  async getPipelineSnapshot() {
    return this.adminService.getDashboardPipeline();
  }

  @Get('compliance-status')
  @Roles(UserRole.ADMIN)
  async getCompliance(): Promise<ComplianceStatus> {
    return this.adminService.getComplianceStatus();
  }

  @Get('liquidity-monitor')
  @Roles(UserRole.ADMIN)
  async getLiquidity(): Promise<LiquidityStats> {
    return this.adminService.getLiquidityStats();
  }

  @Get('broadcasts')
  @Roles(UserRole.ADMIN)
  async getBroadcasts() {
    return this.broadcastService.getRecent();
  }

  @Post('broadcasts')
  @Roles(UserRole.ADMIN)
  async sendBroadcast(
    @Body() dto: CreateBroadcastDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.broadcastService.create(dto, extractActorId(req));
  }

  @Get('investors')
  @Roles(UserRole.ADMIN)
  async getInvestors() {
    return this.adminService.getInvestorsList();
  }

  @Get('investors/:id')
  @Roles(UserRole.ADMIN)
  async getInvestorDetail(@Param('id') id: string) {
    return this.adminService.getInvestorDetail(id);
  }

  @Patch('investors/:id/approve-kyc')
  @Roles(UserRole.ADMIN)
  async approveKyc(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.adminService.approveKyc(id, extractActorId(req));
  }

  @Patch('investors/:id/reject-kyc')
  @Roles(UserRole.ADMIN)
  async reject(
    @Param('id') id: string,
    @Body() body: { reason?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    const adminId = extractActorId(req);
    return this.adminService.rejectKyc(id, body?.reason || '', adminId);
  }

  @Patch('investors/:id/toggle-freeze')
  @Roles(UserRole.ADMIN)
  async toggleFreeze(
    @Param('id') id: string,
    @Body('reason') reason: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.adminService.toggleAccountFreeze(
      id,
      reason || '',
      extractActorId(req),
    );
  }

  @Patch('investors/:userId/broadcast')
  @Roles(UserRole.ADMIN)
  async sendTargetedBroadcast(
    @Param('userId') userId: string,
    @Body() dto: { title: string; message: string; type?: string },
  ) {
    return this.broadcastService.sendTargeted(
      userId,
      dto.title,
      dto.message,
      dto.type || 'DIRECTIVE',
    );
  }

  @Get('partners')
  @Roles(UserRole.ADMIN)
  async getPartners() {
    return this.adminService.getPartnersList();
  }

  @Get('partners/:id')
  @Roles(UserRole.ADMIN)
  async getPartnerDetail(@Param('id') id: string) {
    return this.adminService.getPartnerDetail(id);
  }

  @Post('partners/message')
  @Roles(UserRole.ADMIN)
  async sendPartnerMessage(
    @Body()
    body: {
      userId: string;
      title: string;
      message: string;
      priority?: string;
    },
  ) {
    return this.broadcastService.sendTargeted(
      body.userId,
      body.title,
      body.message,
      body.priority === 'HIGH' ? 'URGENT' : 'DIRECTIVE',
    );
  }

  @Patch('partners/:id/status')
  @Roles(UserRole.ADMIN)
  async updatePartnerStatus(
    @Param('id') id: string,
    @Body('status') status: string,
    @Req() req: AuthenticatedRequest,
  ) {
    if (!status) {
      throw new BadRequestException('Status is required');
    }
    return this.adminService.updatePartnerStatus(
      id,
      status,
      extractActorId(req),
    );
  }

  @Get('assets')
  @Roles(UserRole.ADMIN)
  async getAllAssets() {
    return this.adminService.findAllAssets();
  }

  @Get('assets/:id')
  @Roles(UserRole.ADMIN)
  async getAssetById(@Param('id') id: string) {
    const asset = await this.adminService.findAssetDetail(id);
    if (!asset) {
      throw new NotFoundException(`Asset with ID ${id} not found`);
    }
    return asset;
  }

  @Patch('assets/:id/status')
  @Roles(UserRole.ADMIN)
  async updateAssetStatus(
    @Param('id') id: string,
    @Body() body: { status: string; rejectionReason?: string },
    @Req() req: AuthenticatedRequest,
  ) {
    if (!body?.status) {
      throw new BadRequestException('Status is required');
    }
    return this.adminService.updateAssetStatus(
      id,
      body.status,
      extractActorId(req),
      body.rejectionReason || '',
    );
  }

  @Get('assets/:id/activity')
  @Roles(UserRole.ADMIN)
  async getAssetActivity(@Param('id') assetId: string) {
    return this.adminService.getAssetActivity(assetId);
  }

  @Get('me')
  @Roles(UserRole.ADMIN)
  async getMe(@Req() req: AuthenticatedRequest) {
    return this.adminService.getAdminIdentity(extractActorId(req));
  }

  @Get('my-activity')
  @Roles(UserRole.ADMIN)
  async getMyActivity(@Req() req: AuthenticatedRequest) {
    return this.adminService.getMyAdminActivity(extractActorId(req));
  }

  @Get('distributions/pending')
  @Roles(UserRole.ADMIN)
  async getPendingBatches() {
    return this.distributionService.getGlobalPendingBatches();
  }

  @Post('distributions/approve/:batchId')
  @Roles(UserRole.ADMIN)
  async approveDistribution(
    @Param('batchId') batchId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const adminId = extractActorId(req);
    const result =
      await this.distributionService.approveDistributionBatch(batchId);

    await this.broadcastService.sendTargeted(
      adminId,
      'Yield Distribution Processed',
      `Batch ${batchId} has been successfully approved and paid out.`,
      'DIRECTIVE',
    );

    return result;
  }

  @Post('distributions/reject/:batchId')
  @Roles(UserRole.ADMIN)
  async rejectDistribution(
    @Param('batchId') batchId: string,
    @Body('reason') reason: string,
  ) {
    return this.distributionService.rejectDistributionBatch(batchId, reason);
  }

  @Get('assets/:id/distributions')
  @Roles(UserRole.ADMIN)
  async getAssetDistributions(@Param('id') id: string) {
    return this.adminService.getAssetDistributions(id);
  }

  @Patch('kyc/:id/status')
  @Roles(UserRole.ADMIN)
  async updateKycStatus(
    @Param('id') id: string,
    @Body('status') status: string,
    @Body('reason') reason: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const action =
      status === 'APPROVED' ? AdminAction.APPROVE : AdminAction.REJECT;

    return this.adminService.handleKycAction(
      {
        targetId: id,
        action,
        reason: reason || '',
      },
      extractActorId(req),
    );
  }

  @Patch('partners/:id/toggle-freeze')
  @Roles(UserRole.ADMIN)
  async togglePartnerFreeze(
    @Param('id') id: string,
    @Body('reason') reason: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.adminService.togglePartnerFreeze(
      id,
      reason || '',
      extractActorId(req),
    );
  }

  @Get('explorer/unified')
  @Roles(UserRole.ADMIN)
  async getUnifiedExplorer(
    @Query('query') query?: string,
    @Query('page') page: number = 1,
  ) {
    return this.adminService.getExplorerData(query, page);
  }

  @Get('explorer/state/:targetId')
  @Roles(UserRole.ADMIN)
  async getTargetState(@Param('targetId') targetId: string) {
    return this.adminService.getAddressState(targetId);
  }

  @Get('explorer/transaction/:txHash')
  @Roles(UserRole.ADMIN)
  async getTransactionDetail(@Param('txHash') txHash: string) {
    return this.adminService.getTransactionDetail(txHash);
  }

  @Patch('assets/:id/update-price')
  @Roles(UserRole.ADMIN)
  async updateAssetPrice(
    @Param('id') id: string,
    @Body() dto: UpdateAssetPriceDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const adminId = extractActorId(req);

    const updatedAsset = await this.adminService.updateAssetPrice(
      id,
      dto.newPrice,
      adminId,
    );

    return {
      message: 'Asset price updated and synced to blockchain',
      updatedAsset,
    };
  }
}
