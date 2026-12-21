import {
  Controller,
  Post,
  Body,
  Get,
  Headers,
  BadRequestException,
  UseGuards,
  Param,
  Logger,
} from '@nestjs/common';
import { TradeService } from './trade.service';
import {
  CreateTradeDto,
  CreateTradeIntentDto,
  ExecuteListingTradeDto,
  SubmitTradeTxDto,
} from './dto/create-trade.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { KycGuard } from 'src/auth/guards/kyc.guard';
import { UserRole } from 'src/user/enums/user-role.enum';
import { InvestorProfile } from 'src/investor/investor.entity';
import { CurrentUser } from 'src/auth/decorators/current-user.decorator';
import { SettlementMode } from './trade.entity';
import { TradeStatus } from './enums/trade-status.enum';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('secondary-market/trade')
export class TradeController {
  private readonly logger = new Logger(TradeController.name);

  constructor(
    private readonly tradeService: TradeService,
    @InjectRepository(InvestorProfile)
    private readonly investorRepo: Repository<InvestorProfile>,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  @Post('create')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async create(
    @CurrentUser('userId') userId: string,
    @Body() dto: CreateTradeDto,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');

    const sellerProfile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (!sellerProfile)
      throw new BadRequestException('Investor profile for seller not found');

    return this.tradeService.createTrade(sellerProfile, dto);
  }

  @Post('intent')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async createIntent(
    @CurrentUser('userId') userId: string,
    @Body() body: CreateTradeIntentDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');

    const buyerProfile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (!buyerProfile)
      throw new BadRequestException('Investor profile for buyer not found');

    const idempotencyKey =
      idempotencyKeyHeader?.trim() || body.idempotencyKey?.trim() || undefined;

    return this.tradeService.createTradeIntent(
      body.listingId,
      buyerProfile,
      body?.settlementMode || SettlementMode.ON_CHAIN,
      idempotencyKey,
    );
  }

  @Post(':id/submit-tx')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async submitTransaction(
    @CurrentUser('userId') userId: string,
    @Param('id') tradeId: string,
    @Body() body: SubmitTradeTxDto,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');
    const normalizedTxHash = body.txHash.trim().toLowerCase();

    await this.tradeService.submitOnChainTransaction(
      userId,
      tradeId,
      normalizedTxHash,
    );

    return this.tradeService.verifyOnChainTrade(tradeId, normalizedTxHash);
  }

  @Post('execute/:listingId')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async execute(
    @CurrentUser('userId') userId: string,
    @Param('listingId') listingId: string,
    @Body() body: ExecuteListingTradeDto,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');

    const buyerProfile = await this.investorRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (!buyerProfile)
      throw new BadRequestException('Investor profile for buyer not found');

    const mode = body?.settlementMode || SettlementMode.OFF_CHAIN;

    if (mode === SettlementMode.ON_CHAIN) {
      if (!body?.txHash) {
        throw new BadRequestException(
          'Transaction hash is required for on-chain sync',
        );
      }
      return this.tradeService.syncOnChainTrade(
        listingId,
        buyerProfile,
        body.txHash.trim().toLowerCase(),
      );
    }

    return this.tradeService.executeTrade(listingId, buyerProfile, mode);
  }

  @Get(':id/db-status')
  @Roles(UserRole.INVESTOR)
  async getLiveTradeStatus(
    @CurrentUser('userId') userId: string,
    @Param('id') id: string,
  ) {
    try {
      const current = await this.tradeService.getLiveStatus(id, userId);

      if (current && current.status === TradeStatus.PENDING && current.txHash) {
        await this.tradeService.verifyOnChainTrade(id, current.txHash);
      }
    } catch (error: unknown) {
      this.logger.warn(
        `Trade auto-verification check warning: ${this.formatError(error)}`,
      );
    }

    return this.tradeService.getLiveStatus(id, userId);
  }

  @Get()
  @Roles(UserRole.INVESTOR)
  async allTrades() {
    return this.tradeService.getTrades();
  }

  @Get('active')
  @Roles(UserRole.INVESTOR)
  async getActiveTrades(@CurrentUser('userId') userId: string) {
    return this.tradeService.getUserTrades(userId);
  }

  @Post('settle/:tradeId')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async settle(
    @CurrentUser('userId') userId: string,
    @Param('tradeId') tradeId: string,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');
    return this.tradeService.settleTrade(tradeId, userId);
  }

  @Post(':id/cancel-intent')
  @UseGuards(KycGuard)
  @Roles(UserRole.INVESTOR)
  async cancelIntent(
    @CurrentUser('userId') userId: string,
    @Param('id') tradeId: string,
  ) {
    if (!userId) throw new BadRequestException('Invalid user session');

    return this.tradeService.cancelTradeIntent(tradeId, userId);
  }
}
