import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  UseGuards,
  Req,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { IncomeService } from './income.service';
import { CreateIncomeDto } from './dto/create-income.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from 'src/user/enums/user-role.enum';

interface AuthenticatedRequest extends Request {
  user?: {
    userId?: string;
    sub?: string;
    id?: string;
  };
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('assets/income')
export class IncomeController {
  constructor(private readonly incomeService: IncomeService) {}

  private extractOrgId(
    headers?: Record<string, string | string[] | undefined>,
  ): string | undefined {
    const raw = headers?.['x-organization-id'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  private extractUserId(req: AuthenticatedRequest): string {
    const id = req.user?.userId || req.user?.sub || req.user?.id;
    if (!id) {
      throw new UnauthorizedException('Authenticated user ID not found.');
    }
    return String(id);
  }

  @Post('report')
  @Roles(UserRole.PARTNER, UserRole.ADMIN)
  async submitReport(
    @Req() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() dto: CreateIncomeDto,
  ) {
    const partnerUserId = this.extractUserId(req);
    return await this.incomeService.createReport(
      partnerUserId,
      dto,
      this.extractOrgId(headers),
    );
  }

  @Get(':assetId/history')
  @Roles(UserRole.PARTNER, UserRole.ADMIN)
  async getHistory(
    @Req() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('assetId') assetId: string,
  ) {
    const userId = this.extractUserId(req);
    return await this.incomeService.getAssetHistory(
      assetId,
      userId,
      this.extractOrgId(headers),
    );
  }
}
