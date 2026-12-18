import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { WalletService } from './wallet.service';
import { JwtAuthGuard } from '../auth/guards/jwt.gaurd';
import { LedgerService } from 'src/ledger/ledger.service';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId: string;
  };
}

@Controller('wallet')
@UseGuards(JwtAuthGuard)
export class WalletController {
  constructor(
    private readonly walletService: WalletService,
    private readonly ledgerService: LedgerService,
  ) {}

  @Get('me')
  async getMyWallet(@Req() req: AuthenticatedRequest) {
    return this.walletService.getWallet(req.user.userId);
  }

  @Get('transactions')
  async getMyTransactions(@Req() req: AuthenticatedRequest) {
    return this.ledgerService.findByUser(req.user.userId);
  }

  @Post('dummy-topup')
  async topup(
    @Req() req: AuthenticatedRequest,
    @Body('amount') amount: number,
  ) {
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new BadRequestException('Amount must be a positive number.');
    }
    return this.walletService.topUpDummy(req.user.userId, numericAmount);
  }
}
