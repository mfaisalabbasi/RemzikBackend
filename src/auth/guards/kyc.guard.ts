import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from 'src/user/user.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { KycStatus } from 'src/kyc/enums/kyc-status.enum';
import { PartnerProfile } from '../../partner/partner.entity';
import { PartnerStatus } from '../../partner/enums/partner-status.enum';
import { UserRole } from 'src/user/enums/user-role.enum';
import { OrganizationService } from 'src/organization/organization.service';

@Injectable()
export class KycGuard implements CanActivate {
  constructor(
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(KycProfile)
    private readonly kycRepo: Repository<KycProfile>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    @Optional()
    private readonly orgService?: OrganizationService,
  ) {}

  private extractRequestedOrgId(request: any): string | undefined {
    const raw = request.headers?.['x-organization-id'];
    if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
    return typeof raw === 'string' ? raw.trim() || undefined : undefined;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const userPayload = request.user;
    const userId = userPayload?.userId || userPayload?.id;

    if (!userId) {
      throw new ForbiddenException('User identification missing');
    }

    // --- GATE 0: LIVE DATABASE CHECK (The Kill-Switch) ---
    const user = await this.userRepo.findOne({ where: { id: userId } });

    if (!user || user.isActive === false) {
      throw new ForbiddenException(
        'This account is restricted or inactive. Please contact support.',
      );
    }

    // --- ORG MEMBERSHIP BYPASS FOR LIGHTWEIGHT-ONBOARDED TEAM MEMBERS ---
    if (this.orgService) {
      const requestedOrgId = this.extractRequestedOrgId(request);
      const activeOrg = await this.orgService.getActiveMembershipForUser(
        userId,
        requestedOrgId,
      );
      if (activeOrg) {
        return true;
      }
    }

    // --- GATE 1: INDIVIDUAL KYC ---
    const kyc = await this.kycRepo.findOne({
      where: { user: { id: userId } },
    });

    if (!kyc || kyc.status !== KycStatus.APPROVED) {
      throw new ForbiddenException(
        `Personal KYC is ${kyc?.status || 'MISSING'}. Approval required.`,
      );
    }

    // --- GATE 2: ROLE-SPECIFIC (Partners Only) ---
    if (user.role === UserRole.PARTNER) {
      const partner = await this.partnerRepo.findOne({
        where: { user: { id: userId } },
      });

      if (!partner || partner.status !== PartnerStatus.APPROVED) {
        throw new ForbiddenException(
          `Business verification is ${partner?.status || 'PENDING'}. Corporate approval required.`,
        );
      }
    }

    return true;
  }
}
