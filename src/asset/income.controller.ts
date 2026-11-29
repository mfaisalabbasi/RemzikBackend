import {
  Controller,
  Post,
  Body,
  Get,
  Param,
  UseGuards,
  Request,
  Headers,
  UnauthorizedException,
} from '@nestjs/common';
import { IncomeService } from './income.service';
import { CreateIncomeDto } from './dto/create-income.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';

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

  private extractUserId(req: any): string {
    const id = req.user?.userId || req.user?.id;
    if (!id) {
      throw new UnauthorizedException('Authenticated user ID not found.');
    }
    return String(id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('report')
  async submitReport(
    @Request() req,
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

  @UseGuards(JwtAuthGuard)
  @Get(':assetId/history')
  async getHistory(
    @Request() req,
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
