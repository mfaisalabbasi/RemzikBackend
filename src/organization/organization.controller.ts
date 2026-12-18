import {
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  Headers,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { OrganizationService } from './organization.service';
import {
  CreateOrganizationDto,
  InvitationTokenDto,
  InviteMemberDto,
  SelectOrganizationContextDto,
  UpdateMemberRoleDto,
  UpdateMemberStatusDto,
  UpdateOrganizationDto,
} from './dto/organization.dto';
import { JwtAuthGuard } from 'src/auth/guards/jwt.gaurd';

interface AuthenticatedRequest extends ExpressRequest {
  user: {
    userId: string;
  };
}

@Controller('partners/organization')
export class OrganizationController {
  constructor(private readonly orgService: OrganizationService) {}

  @Get('invitations/preview')
  previewInvitation(@Query('token') token: string) {
    return this.orgService.previewInvitation(token);
  }

  @UseGuards(JwtAuthGuard)
  @Get('context')
  getContext(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.getOrganizationContext(req.user.userId, orgId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('context/select')
  selectContext(
    @Req() req: AuthenticatedRequest,
    @Body() dto: SelectOrganizationContextDto,
  ) {
    return this.orgService.selectOrganizationContext(
      req.user.userId,
      dto.organizationId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  getMyOrganization(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.getMyOrganization(req.user.userId, orgId);
  }

  @UseGuards(JwtAuthGuard)
  @Post()
  createOrganization(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreateOrganizationDto,
  ) {
    return this.orgService.createOrganization(req.user.userId, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  updateOrganization(
    @Req() req: AuthenticatedRequest,
    @Body() dto: UpdateOrganizationDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.updateOrganization(req.user.userId, dto, orgId);
  }

  @UseGuards(JwtAuthGuard)
  @Get('members')
  listMembers(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.listMembers(req.user.userId, orgId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('members/invite')
  inviteMember(
    @Req() req: AuthenticatedRequest,
    @Body() dto: InviteMemberDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.inviteMember(req.user.userId, dto, orgId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/accept')
  acceptInvitation(
    @Req() req: AuthenticatedRequest,
    @Body() dto: InvitationTokenDto,
  ) {
    return this.orgService.acceptInvitation(dto.token, req.user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/decline')
  declineInvitation(
    @Req() req: AuthenticatedRequest,
    @Body() dto: InvitationTokenDto,
  ) {
    return this.orgService.declineInvitation(dto.token, req.user.userId);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/:invitationId/resend')
  resendInvitation(
    @Req() req: AuthenticatedRequest,
    @Param('invitationId') invitationId: string,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.resendInvitation(
      req.user.userId,
      invitationId,
      orgId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/:invitationId/revoke')
  revokeInvitation(
    @Req() req: AuthenticatedRequest,
    @Param('invitationId') invitationId: string,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.revokeInvitation(
      req.user.userId,
      invitationId,
      orgId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Patch('members/:memberId/role')
  updateMemberRole(
    @Req() req: AuthenticatedRequest,
    @Param('memberId') memberId: string,
    @Body() dto: UpdateMemberRoleDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.updateMemberRole(
      req.user.userId,
      memberId,
      dto,
      orgId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Patch('members/:memberId/status')
  updateMemberStatus(
    @Req() req: AuthenticatedRequest,
    @Param('memberId') memberId: string,
    @Body() dto: UpdateMemberStatusDto,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.updateMemberStatus(
      req.user.userId,
      memberId,
      dto,
      orgId,
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('audit-logs')
  getAuditLogs(
    @Req() req: AuthenticatedRequest,
    @Query('limit') limit?: string,
    @Headers('x-organization-id') orgId?: string,
  ) {
    const parsedLimit = limit ? Number(limit) : 100;
    return this.orgService.getAuditLogs(req.user.userId, orgId, parsedLimit);
  }

  @UseGuards(JwtAuthGuard)
  @Post('leave')
  leaveOrganization(
    @Req() req: AuthenticatedRequest,
    @Headers('x-organization-id') orgId?: string,
  ) {
    return this.orgService.leaveOrganization(req.user.userId, orgId);
  }
}
