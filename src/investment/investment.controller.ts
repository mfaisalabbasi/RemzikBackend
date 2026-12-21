import {
  Body,
  Controller,
  Get,
  Headers,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { getQueueToken } from '@nestjs/bull';
import type { Queue } from 'bull';

import {
  InvestmentService,
  type InvestmentListItem,
} from './investment.service';

import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { KycGuard } from 'src/auth/guards/kyc.guard';

import { UserRole } from '../user/enums/user-role.enum';
import { InvestmentStatus } from './enums/investment-status.enum';

import {
  CreateInvestmentDto,
  SettlementMode,
} from './dto/create-investment.dto';
import { CreateInvestmentIntentDto } from './dto/create-investment-intent.dto';
import { SubmitTxDto } from './dto/submit-tx.dto';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId: string;
  };
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('investments')
export class InvestmentController {
  constructor(
    private readonly investmentService: InvestmentService,

    @Inject(getQueueToken('investment-queue'))
    private readonly investmentQueue: Queue,
  ) {}

  private async isQueueAvailable(): Promise<boolean> {
    try {
      await Promise.race([
        this.investmentQueue.client.ping(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('REDIS_TIMEOUT')), 800),
        ),
      ]);
      return true;
    } catch {
      return false;
    }
  }

  @Post()
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async create(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateInvestmentDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string,
  ) {
    if (dto.settlementMode === SettlementMode.ON_CHAIN) {
      throw new HttpException(
        'On-chain investments must use the investment intent flow.',
        HttpStatus.BAD_REQUEST,
      );
    }

    const queueHealthy = await this.isQueueAvailable();
    if (!queueHealthy) {
      throw new HttpException(
        'Investment service is temporarily unavailable.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const headerKey = idempotencyKeyHeader?.trim();

    return this.investmentService.createInvestment(req.user.userId, {
      ...dto,
      transactionId: dto.transactionId || headerKey || '',
    });
  }

  @Post('intent')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async createIntent(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateInvestmentIntentDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string,
  ) {
    const idempotencyKey =
      idempotencyKeyHeader?.trim() || dto.idempotencyKey?.trim() || undefined;

    return this.investmentService.createInvestmentIntent(req.user.userId, {
      ...dto,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  }

  @Post(':id/submit-tx')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async submitTransaction(
    @Req() req: AuthenticatedRequest,
    @Param('id') investmentId: string,
    @Body() dto: SubmitTxDto,
  ) {
    const submitted = await this.investmentService.submitOnChainTransaction(
      req.user.userId,
      investmentId,
      dto.txHash,
    );

    if (submitted.status === InvestmentStatus.CONFIRMED) {
      return submitted;
    }

    return this.investmentService.verifyOnChainInvestment(
      investmentId,
      dto.txHash,
    );
  }

  @Post(':id/fail')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async markFailed(
    @Req() req: AuthenticatedRequest,
    @Param('id') investmentId: string,
    @Body() body?: { reason?: string },
  ) {
    return this.investmentService.failUserInvestment(
      req.user.userId,
      investmentId,
      body?.reason ||
        'On-chain investment cancelled or failed before confirmation.',
    );
  }

  @Patch(':id/confirm')
  @Roles(UserRole.ADMIN)
  async confirm(@Param('id') id: string) {
    return this.investmentService.confirmInvestment(id);
  }

  @Get('me')
  @Roles(UserRole.INVESTOR)
  async getMy(@Req() req: AuthenticatedRequest): Promise<InvestmentListItem[]> {
    return this.investmentService.getMyInvestments(req.user.userId);
  }

  @Get(':id/db-status')
  @Roles(UserRole.INVESTOR)
  async getLiveInvestmentStatus(
    @Req() req: AuthenticatedRequest,
    @Param('id') id: string,
  ) {
    const current = await this.investmentService.getLiveStatus(
      id,
      req.user.userId,
    );

    if (
      current &&
      (current.status === InvestmentStatus.PENDING ||
        current.status === InvestmentStatus.PROCESSING) &&
      current.txHash &&
      (await this.isQueueAvailable())
    ) {
      await this.investmentQueue.add(
        'verify-onchain-investment',
        {
          investmentId: id,
          txHash: current.txHash,
        },
        {
          jobId: `onchain-poll-${id}-${current.txHash.toLowerCase()}`,
          attempts: 15,
          backoff: {
            type: 'fixed',
            delay: 5000,
          },
          removeOnComplete: true,
          removeOnFail: false,
        },
      );
    }

    return current;
  }
}
