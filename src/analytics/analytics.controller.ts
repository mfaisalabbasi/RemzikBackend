import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  /**
   * Get analytics for an investor/user
   */
  @Get('investor/:userId')
  @Roles(UserRole.INVESTOR, UserRole.PARTNER, UserRole.ADMIN)
  async investorReport(@Param('userId') userId: string) {
    return this.analyticsService.getUserAnalytics(userId);
  }

  /**
   * Get analytics for a partner
   */
  @Get('partner/:partnerId')
  @Roles(UserRole.PARTNER, UserRole.ADMIN)
  async partnerReport(@Param('partnerId') partnerId: string) {
    return this.analyticsService.getPartnerAnalytics(partnerId);
  }

  /**
   * Admin-wide analytics
   */
  @Get('admin')
  @Roles(UserRole.ADMIN)
  async adminReport() {
    return this.analyticsService.getAdminAnalytics();
  }
}
