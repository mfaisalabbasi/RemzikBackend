import {
  Controller,
  Post,
  Get,
  Patch,
  Body,
  Param,
  Headers,
  Req,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { PartnerService } from './partner.service';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { Roles } from 'src/auth/decorators/roles.decorator';
import { UserRole } from '../user/enums/user-role.enum';
import { CreatePartnerProfileDto } from './dto/create-partner-profile.dto';
import { UpdatePartnerCompanyDto } from './dto/update-partner-only.dto';
import { UpdatePartnerStatusDto } from './dto/update-admin-only.dto';
import {
  FileInterceptor,
  FileFieldsInterceptor,
} from '@nestjs/platform-express';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId: string;
  };
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('partners')
export class PartnerController {
  constructor(private readonly partnerService: PartnerService) {}

  @Post('me')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  createMyProfile(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreatePartnerProfileDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.createProfile(
      req.user.userId,
      dto,
      undefined,
      orgId,
    );
  }

  @Get('me')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  getMyProfile(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.getMyProfile(req.user.userId, orgId);
  }

  @Patch('me')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  updateMyProfile(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdatePartnerCompanyDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.updateCompany(req.user.userId, dto, orgId);
  }

  @Patch(':id/status')
  @Roles(UserRole.ADMIN)
  updateStatus(@Param('id') id: string, @Body() dto: UpdatePartnerStatusDto) {
    return this.partnerService.updateStatus(id, dto.status);
  }

  @Get('profile')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  getProfile(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.getProfile(req.user.userId, orgId);
  }

  @Patch('profile')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  updateProfile(
    @Req() req: AuthenticatedRequest,
    @Body() body: { name?: string; address?: string; avatar?: string },
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.updateProfile(req.user.userId, body, orgId);
  }

  @Get('profile/stats')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  getStats(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.getProfileStats(req.user.userId, orgId);
  }

  @Post('profile/avatar')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  @UseInterceptors(FileInterceptor('file'))
  uploadAvatar(
    @Req() req: AuthenticatedRequest,
    @UploadedFile() file: Express.Multer.File,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.uploadAvatar(req.user.userId, file, orgId);
  }

  @Post('verify-business')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  @UseInterceptors(
    FileFieldsInterceptor([
      { name: 'crDocument', maxCount: 1 },
      { name: 'taxDocument', maxCount: 1 },
    ]),
  )
  async verifyBusiness(
    @Req() req: AuthenticatedRequest,
    @UploadedFiles()
    files: {
      crDocument?: Express.Multer.File[];
      taxDocument?: Express.Multer.File[];
    },
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.partnerService.uploadBusinessDocs(
      req.user.userId,
      files,
      orgId,
    );
  }

  @Get('business-profile')
  @Roles(UserRole.PARTNER, UserRole.INVESTOR)
  async getBusinessProfile(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    const profile = await this.partnerService.getMyProfile(
      req.user.userId,
      orgId,
    );
    return {
      status: profile?.status ?? null,
      companyName: profile?.companyName ?? null,
      hasCr: Boolean(profile?.commercialRegistration),
      hasTax: Boolean(profile?.amlPolicy),
    };
  }
}
