import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Request } from 'express';
import { User } from 'src/user/user.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { KycStatus } from 'src/kyc/enums/kyc-status.enum';
import { PartnerProfile } from 'src/partner/partner.entity';
import { PartnerStatus } from 'src/partner/enums/partner-status.enum';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

interface GuardRequest extends Request {
  user?: {
    userId?: string;
    sub?: string;
    id?: string;
  };
  organization?: unknown;
  organizationMembership?: unknown;
}

const ALLOWED_ASSET_STRUCTURING_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.ORIGINATOR,
];

@Injectable()
export class VerifiedPartnerOnboardingGuard implements CanActivate {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(KycProfile)
    private readonly kycRepo: Repository<KycProfile>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    private readonly orgService: OrganizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<GuardRequest>();
    const userPayload = request.user;
    const userId = userPayload?.userId || userPayload?.sub || userPayload?.id;

    if (!userId) {
      throw new UnauthorizedException('Authentication required.');
    }

    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user || user.isActive === false) {
      throw new ForbiddenException(
        'This account is restricted or inactive. Please contact support.',
      );
    }

    const rawOrgHeader = request.headers?.['x-organization-id'];
    const headerOrgId =
      typeof rawOrgHeader === 'string'
        ? rawOrgHeader.trim() || undefined
        : undefined;

    const activeOrg = await this.orgService.getActiveMembershipForUser(
      userId,
      headerOrgId,
    );

    if (activeOrg) {
      if (
        !ALLOWED_ASSET_STRUCTURING_ROLES.includes(activeOrg.membership.role)
      ) {
        throw new ForbiddenException(
          `Role ${activeOrg.membership.role} cannot submit assets or structure investment tranches. Required: ${ALLOWED_ASSET_STRUCTURING_ROLES.join(', ')}.`,
        );
      }

      const orgVerificationStatus = activeOrg.organization.verificationStatus;

      if (String(orgVerificationStatus) !== 'VERIFIED') {
        const partner = activeOrg.organization.legacyPartnerId
          ? await this.partnerRepo.findOne({
              where: { id: activeOrg.organization.legacyPartnerId },
              relations: ['user'],
            })
          : await this.partnerRepo.findOne({
              where: { user: { id: userId } },
              relations: ['user'],
            });

        if (!partner || partner.status !== PartnerStatus.APPROVED) {
          throw new ForbiddenException(
            `Organization verification is ${String(orgVerificationStatus || partner?.status || 'PENDING')}. Approved organization verification is required before asset onboarding or tranche structuring.`,
          );
        }

        if (partner.user?.id === userId) {
          const kyc = await this.kycRepo.findOne({
            where: { user: { id: userId } },
          });
          if (!kyc || kyc.status !== KycStatus.APPROVED) {
            throw new ForbiddenException(
              `Personal KYC is ${kyc?.status || 'MISSING'}. KYC approval is required before asset onboarding or tranche structuring.`,
            );
          }
        }
      }

      request.organization = activeOrg.organization;
      request.organizationMembership = activeOrg.membership;
      return true;
    }

    // Fallback for standalone / legacy partner flow without an active org membership
    const kyc = await this.kycRepo.findOne({
      where: { user: { id: userId } },
    });
    if (!kyc || kyc.status !== KycStatus.APPROVED) {
      throw new ForbiddenException(
        `Personal KYC is ${kyc?.status || 'MISSING'}. KYC approval is required before asset onboarding or tranche structuring.`,
      );
    }

    const partner = await this.partnerRepo.findOne({
      where: { user: { id: userId } },
    });
    if (!partner || partner.status !== PartnerStatus.APPROVED) {
      throw new ForbiddenException(
        `Partner profile is ${partner?.status || 'PENDING'}. Approved partner verification is required before asset onboarding or tranche structuring.`,
      );
    }

    return true;
  }
}
