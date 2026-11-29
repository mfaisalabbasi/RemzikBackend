import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ORG_ROLES_KEY } from '../decorators/org-roles.decorator';
import { OrganizationRole } from '../enums/organization.enums';
import { OrganizationService } from '../organization.service';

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

    const req = context.switchToHttp().getRequest();
    const userId: string | undefined =
      req.user?.userId || req.user?.id || req.user?.sub;

    if (!userId) {
      throw new ForbiddenException('Authenticated user context is missing.');
    }

    const headerOrgId: string | undefined =
      typeof req.headers?.['x-organization-id'] === 'string'
        ? req.headers['x-organization-id'].trim()
        : undefined;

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
