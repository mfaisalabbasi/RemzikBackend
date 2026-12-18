import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request as ExpressRequest } from 'express';
import { ORG_ROLES_KEY } from '../decorators/org-roles.decorator';
import { OrganizationRole } from '../enums/organization.enums';
import { OrganizationService } from '../organization.service';
import type { Organization } from '../entities/organization.entity';
import type { OrganizationMember } from '../entities/organization-member.entity';

interface OrgRequest extends ExpressRequest {
  user?: {
    userId?: string;
    id?: string;
    sub?: string;
  };
  organization?: Organization;
  organizationMembership?: OrganizationMember;
}

@Injectable()
export class OrgRolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly orgService: OrganizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<OrganizationRole[]>(
      ORG_ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<OrgRequest>();
    const userId = req.user?.userId || req.user?.id || req.user?.sub;

    if (!userId) {
      throw new ForbiddenException('Authenticated user context is missing.');
    }

    const rawHeader = req.headers?.['x-organization-id'];
    const headerOrgId =
      typeof rawHeader === 'string' ? rawHeader.trim() : undefined;

    const active = await this.orgService.getActiveMembershipForUser(
      userId,
      headerOrgId,
    );
    if (!active) {
      throw new ForbiddenException(
        'No active organization membership found for this user.',
      );
    }

    req.organization = active.organization;
    req.organizationMembership = active.membership;

    if (!requiredRoles.includes(active.membership.role)) {
      throw new ForbiddenException(
        `Role ${active.membership.role} is not permitted for this action. Required: ${requiredRoles.join(', ')}.`,
      );
    }

    return true;
  }
}
