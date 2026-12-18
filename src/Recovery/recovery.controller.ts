import {
  Controller,
  Post,
  Get,
  Patch,
  Body,
  Param,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  RecoveryService,
  type AdminRecoveryRequestItem,
} from './recovery.service';
import { CreateRecoveryRequestDto } from './recovery.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from '../user/enums/user-role.enum';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId?: string;
    id?: string;
  };
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('recovery')
export class RecoveryController {
  constructor(private readonly recoveryService: RecoveryService) {}

  private resolveUserId(req: AuthenticatedRequest): string {
    return req.user.userId || req.user.id || '';
  }

  @Post('request')
  @Roles(UserRole.INVESTOR)
  async createRequest(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateRecoveryRequestDto,
  ) {
    return this.recoveryService.createRequest(this.resolveUserId(req), dto);
  }

  @Post('verification')
  @Roles(UserRole.INVESTOR)
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'document', maxCount: 1 },
        { name: 'selfie', maxCount: 1 },
      ],
      {
        storage: memoryStorage(),
        limits: { fileSize: 5 * 1024 * 1024 },
      },
    ),
  )
  async submitVerification(
    @Req() req: AuthenticatedRequest,
    @Body()
    body: {
      requestId: string;
      documentType: string;
      phoneOtp?: string;
      emailOtp?: string;
    },
    @UploadedFiles()
    files: {
      document?: Express.Multer.File[];
      selfie?: Express.Multer.File[];
    },
  ) {
    const documentFile = files?.document?.[0] ?? null;
    const selfieFile = files?.selfie?.[0] ?? null;

    return this.recoveryService.submitVerification(this.resolveUserId(req), {
      requestId: body.requestId,
      documentType: body.documentType,
      documentFile,
      selfieFile,
      phoneOtp: body.phoneOtp || '',
      emailOtp: body.emailOtp || '',
    });
  }

  @Get('status')
  @Roles(UserRole.INVESTOR)
  async getStatus(@Req() req: AuthenticatedRequest) {
    const requests = await this.recoveryService.getRequestsByUser(
      this.resolveUserId(req),
    );
    const latestRequest = requests && requests.length > 0 ? requests[0] : null;
    return { request: latestRequest };
  }

  @Get('my-requests')
  @Roles(UserRole.INVESTOR)
  async getMyRequests(@Req() req: AuthenticatedRequest) {
    return this.recoveryService.getRequestsByUser(this.resolveUserId(req));
  }

  @Get('admin/all')
  @Roles(UserRole.ADMIN)
  async getAllRecoveriesForAdmin(): Promise<AdminRecoveryRequestItem[]> {
    return this.recoveryService.getAllRequestsForAdmin();
  }

  @Patch('admin/:id/approve')
  @Roles(UserRole.ADMIN)
  async approveRecovery(
    @Param('id') id: string,
    @Body() body?: { tokenAddress?: string; amount?: string },
  ) {
    return this.recoveryService.approveAndExecute(
      id,
      body?.tokenAddress || '0x_default_token',
      body?.amount || '0',
    );
  }
}
