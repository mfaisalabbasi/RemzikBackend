import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt.gaurd';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../user/enums/user-role.enum';
import { BlockchainIntelligenceService } from './blockchain-intelligence.service';

@Controller('admin/blockchain')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class BlockchainIntelligenceController {
  constructor(
    private readonly intelligenceService: BlockchainIntelligenceService,
  ) {}

  @Get('overview')
  getOverview() {
    return this.intelligenceService.getOverview();
  }

  @Get('tokens')
  getTokens() {
    return this.intelligenceService.getTokens();
  }

  @Get('tokens/flows')
  getTokenFlows(@Query('tokenAddress') tokenAddress?: string) {
    return this.intelligenceService.getTokenFlows(tokenAddress);
  }

  @Get('contracts')
  getContracts() {
    return this.intelligenceService.getContracts();
  }

  @Get('wallets/:address')
  getWallet(@Param('address') address: string) {
    return this.intelligenceService.getWallet(address);
  }

  @Get('marketplace/listings')
  getMarketplaceListings() {
    return this.intelligenceService.getMarketplaceListings();
  }

  @Get('health')
  getHealth() {
    return this.intelligenceService.getHealth();
  }

  @Get('reconciliation')
  getReconciliation() {
    return this.intelligenceService.getReconciliation();
  }
  @Get('tranches')
  getTranches() {
    return this.intelligenceService.getTranches();
  }
}
