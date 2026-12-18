import {
  Body,
  Controller,
  Headers,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { TokenizationService } from './tokenization.service';
import { CreateTokenizationDto } from './dto/create-tokenization.dto';
import { JwtAuthGuard } from '../auth/guards/jwt.gaurd';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../user/enums/user-role.enum';

interface AuthenticatedRequest extends ExpressRequest {
  user?: {
    userId?: string;
    id?: string;
  };
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('tokenization')
export class TokenizationController {
  constructor(private readonly service: TokenizationService) {}

  private extractHeader(
    headers: Record<string, string | string[] | undefined> | undefined,
    key: string,
  ): string | undefined {
    const raw = headers?.[key.toLowerCase()];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  @Post('products/:productId')
  @Roles(UserRole.ADMIN)
  tokenizeProduct(
    @Req() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('productId') productId: string,
    @Body() dto: CreateTokenizationDto,
  ) {
    const actorUserId = req.user?.userId || req.user?.id;
    const requestedOrgId = this.extractHeader(headers, 'x-organization-id');
    const idempotencyKey = this.extractHeader(headers, 'x-idempotency-key');
    return this.service.tokenizeProduct(productId, dto, {
      actorUserId,
      requestedOrgId,
      idempotencyKey,
    });
  }

  @Post(':assetId')
  @Roles(UserRole.ADMIN)
  tokenize(
    @Req() req: AuthenticatedRequest,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('assetId') assetId: string,
    @Body() dto: CreateTokenizationDto,
  ) {
    const actorUserId = req.user?.userId || req.user?.id;
    const requestedOrgId = this.extractHeader(headers, 'x-organization-id');
    const idempotencyKey = this.extractHeader(headers, 'x-idempotency-key');
    return this.service.tokenizeAsset(assetId, dto, {
      actorUserId,
      requestedOrgId,
      idempotencyKey,
    });
  }
}
