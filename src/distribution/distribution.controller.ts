import {
  Controller,
  Post,
  Body,
  UseGuards,
  Request,
  Headers,
  BadRequestException,
  UnauthorizedException,
  Param,
  Get,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { DistributionService } from './distribution.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';

interface AuthenticatedRequest extends ExpressRequest {
  user?: {
    userId?: string;
    id?: string;
    sub?: string;
  };
}

@Controller('distributions')
export class DistributionController {
  constructor(private readonly distributionService: DistributionService) {}

  private extractOrgId(
    headers?: Record<string, string | string[] | undefined>,
  ): string | undefined {
    const raw = headers?.['x-organization-id'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  private extractUserId(req: AuthenticatedRequest): string {
    const id = req.user?.userId || req.user?.id || req.user?.sub;
    if (!id) {
      throw new UnauthorizedException('Authenticated user ID not found.');
    }
    return String(id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('trigger-from-income')
  async triggerFromIncome(
    @Body() body: { incomeId?: string; productId?: string },
    @Request() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const incomeId = body?.incomeId;
    if (!incomeId) {
      throw new BadRequestException(
        'The payload field "incomeId" is missing or unreadable.',
      );
    }

    const partnerUserId = this.extractUserId(req);

    return this.distributionService.triggerDistributionFromIncome(
      incomeId,
      partnerUserId,
      body?.productId,
      this.extractOrgId(headers),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('partner/assets/:id/distribute')
  async distribute(
    @Param('id') assetId: string,
    @Body('amount') amount: number,
    @Body('productId') productId: string | undefined,
    @Request() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const partnerUserId = this.extractUserId(req);

    return this.distributionService.triggerYieldDistribution(
      partnerUserId,
      assetId,
      amount,
      undefined,
      productId,
      this.extractOrgId(headers),
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Get('admin/pending-batches')
  async getPendingBatches(
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    return this.distributionService.getGlobalPendingBatches(
      this.extractOrgId(headers),
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Post('admin/batches/:batchId/approve')
  async approveBatch(
    @Param('batchId') batchId: string,
    @Request() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const actorUserId = this.extractUserId(req);
    return this.distributionService.approveDistributionBatch(
      batchId,
      actorUserId,
      this.extractOrgId(headers),
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @Post('admin/batches/:batchId/reject')
  async rejectBatch(
    @Param('batchId') batchId: string,
    @Body('reason') reason: string | undefined,
    @Request() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const actorUserId = this.extractUserId(req);
    return this.distributionService.rejectDistributionBatch(
      batchId,
      reason || 'Rejected by admin',
      actorUserId,
      this.extractOrgId(headers),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('proof/:batchId')
  async getYieldProof(
    @Param('batchId') batchId: string,
    @Request() req: AuthenticatedRequest,
  ) {
    const userId = this.extractUserId(req);
    return this.distributionService.getUserMerkleProof(batchId, userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('confirm-onchain-claim')
  async confirmOnChainClaim(
    @Body() body: { batchId?: string; txHash?: string },
    @Request() req: AuthenticatedRequest,
  ) {
    const batchId = body?.batchId;
    if (!batchId) {
      throw new BadRequestException('The payload field "batchId" is required.');
    }
    const userId = this.extractUserId(req);
    return this.distributionService.confirmOnChainClaim(
      batchId,
      userId,
      body?.txHash,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('my-distributions')
  async getMyDistributions(@Request() req: AuthenticatedRequest) {
    const userId = this.extractUserId(req);
    return this.distributionService.getUserDistributions(userId);
  }
}
