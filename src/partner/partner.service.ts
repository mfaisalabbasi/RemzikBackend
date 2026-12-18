import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository, EntityManager } from 'typeorm';
import { PartnerProfile } from './partner.entity';
import { CreatePartnerProfileDto } from './dto/create-partner-profile.dto';
import { UpdatePartnerCompanyDto } from './dto/update-partner-only.dto';
import { PartnerStatus } from './enums/partner-status.enum';
import { Asset } from '../asset/asset.entity';
import { StorageService } from '../storage/storage.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';
import { User } from 'src/user/user.entity';
import { v4 as uuid } from 'uuid';

interface PartnerScope {
  user: User | null;
  profile: PartnerProfile | null;
  organizationId: string | null;
  organizationName: string | null;
  orgRole: OrganizationRole | null;
}

interface UpdatePartnerProfileInput {
  name?: string;
  address?: string;
  avatar?: string;
}

interface BusinessDocsFiles {
  crDocument?: Express.Multer.File[];
  taxDocument?: Express.Multer.File[];
}

type AssetWithValuation = Asset & {
  totalValue?: number | string | null;
};

const PARTNER_PROFILE_EDITOR_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.COMPLIANCE,
];

const PARTNER_DOC_EDITOR_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.COMPLIANCE,
  OrganizationRole.ORIGINATOR,
];

@Injectable()
export class PartnerService {
  private readonly logger = new Logger(PartnerService.name);

  constructor(
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,

    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,

    @InjectRepository(User)
    private readonly userRepo: Repository<User>,

    private readonly storageService: StorageService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private async resolvePartnerScope(
    userId: string,
    requestedOrgId?: string,
    options?: { allowMemberWithoutPartnerProfile?: boolean },
  ): Promise<PartnerScope> {
    const activeOrg = await this.orgService.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );

    let profile = await this.partnerRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (!profile && activeOrg?.organization.legacyPartnerId) {
      profile = await this.partnerRepo.findOne({
        where: { id: activeOrg.organization.legacyPartnerId },
        relations: ['user'],
      });
    }

    const user =
      profile?.user ??
      (await this.userRepo.findOne({ where: { id: userId } })) ??
      null;

    if (!profile && !activeOrg) {
      throw new NotFoundException('Partner or organization context not found');
    }

    if (!profile && !options?.allowMemberWithoutPartnerProfile) {
      throw new NotFoundException('Partner profile not found');
    }

    return {
      user,
      profile,
      organizationId: activeOrg?.organization.id ?? null,
      organizationName: activeOrg?.organization.legalName ?? null,
      orgRole: activeOrg?.membership.role ?? null,
    };
  }

  private assertOrgRole(
    orgRole: OrganizationRole | null,
    allowed: OrganizationRole[],
    actionLabel: string,
  ): void {
    if (orgRole && !allowed.includes(orgRole)) {
      throw new ForbiddenException(
        `Role ${orgRole} cannot ${actionLabel}. Required: ${allowed.join(', ')}.`,
      );
    }
  }

  private async findScopedAssetsForProfile(
    profile: PartnerProfile | null,
    organizationId: string | null,
  ): Promise<AssetWithValuation[]> {
    if (organizationId && profile) {
      return this.assetRepo.find({
        where: [
          { organizationId },
          { partner: { id: profile.id }, organizationId: IsNull() },
        ],
      });
    }

    if (organizationId) {
      return this.assetRepo.find({
        where: { organizationId },
      });
    }

    if (profile) {
      return this.assetRepo.find({
        where: { partner: { id: profile.id } },
      });
    }

    return [];
  }

  async createProfile(
    userId: string,
    dto: CreatePartnerProfileDto,
    manager?: EntityManager,
    requestedOrgId?: string,
  ): Promise<PartnerProfile> {
    const repo = manager
      ? manager.getRepository(PartnerProfile)
      : this.partnerRepo;

    const existing = await repo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (existing) {
      throw new BadRequestException('Partner profile already exists');
    }

    const profile = repo.create({
      companyName: dto.companyName,
      status: PartnerStatus.PENDING,
      user: { id: userId } as User,
    });

    const savedProfile = await repo.save(profile);

    const activeOrg = await this.orgService.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );
    if (!activeOrg) {
      try {
        await this.orgService.createOrganization(userId, {
          legalName: dto.companyName,
          tradingName: dto.companyName,
        });
      } catch (err: unknown) {
        this.logger.warn(
          `Could not auto-provision organization for partner ${userId}: ${this.formatError(err)}`,
        );
      }
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'partner.created',
        {
          title: 'Partner Application Submitted',
          message: `Your application for "${dto.companyName}" has been submitted and is pending review.`,
          companyName: dto.companyName,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send partner creation notification: ${this.formatError(err)}`,
      );
    }

    return savedProfile;
  }

  async getMyProfile(
    userId: string,
    requestedOrgId?: string,
  ): Promise<PartnerProfile | null> {
    const { profile } = await this.resolvePartnerScope(userId, requestedOrgId, {
      allowMemberWithoutPartnerProfile: true,
    });
    return profile;
  }

  async updateCompany(
    userId: string,
    dto: UpdatePartnerCompanyDto,
    requestedOrgId?: string,
  ): Promise<PartnerProfile> {
    const { profile, organizationId, orgRole } = await this.resolvePartnerScope(
      userId,
      requestedOrgId,
    );
    if (!profile) {
      throw new NotFoundException('Partner profile not found');
    }

    this.assertOrgRole(
      orgRole,
      PARTNER_PROFILE_EDITOR_ROLES,
      'update company details',
    );

    if (profile.status !== PartnerStatus.PENDING) {
      throw new BadRequestException('Cannot update company after approval');
    }

    const previousCompanyName = profile.companyName;
    profile.companyName = dto.companyName;
    const saved = await this.partnerRepo.save(profile);

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_COMPANY_UPDATED',
        entityType: 'PartnerProfile',
        entityId: saved.id,
        metadata: {
          previousCompanyName,
          companyName: saved.companyName,
        },
      });
    }

    return saved;
  }

  async updateStatus(
    id: string,
    status: PartnerStatus,
  ): Promise<PartnerProfile> {
    const partner = await this.partnerRepo.findOne({
      where: { id },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException('Partner not found');
    if (partner.status !== PartnerStatus.PENDING) {
      throw new BadRequestException('Status already decided');
    }
    partner.status = status;
    const saved = await this.partnerRepo.save(partner);

    if (status === PartnerStatus.APPROVED && partner.user) {
      await this.approve(partner.id);
    } else if (status === PartnerStatus.REJECTED && partner.user) {
      await this.reject(partner.id, 'Status updated by administrator');
    }

    return saved;
  }

  async approve(partnerId: string): Promise<void> {
    const partner = await this.partnerRepo.findOne({
      where: { id: partnerId },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException('Partner not found');

    partner.status = PartnerStatus.APPROVED;
    await this.partnerRepo.save(partner);

    if (partner.user) {
      try {
        await this.notificationOrchestrator.buildAndSave(
          partner.user.id,
          'partner.approved',
          {
            title: 'Partner Account Approved!',
            message: `Your company profile "${partner.companyName}" has been approved. You can now list and manage assets.`,
            companyName: partner.companyName,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send partner approval notification: ${this.formatError(err)}`,
        );
      }
    }
  }

  async reject(partnerId: string, reason?: string): Promise<void> {
    const partner = await this.partnerRepo.findOne({
      where: { id: partnerId },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException('Partner not found');

    partner.status = PartnerStatus.REJECTED;
    await this.partnerRepo.save(partner);

    if (partner.user) {
      try {
        await this.notificationOrchestrator.buildAndSave(
          partner.user.id,
          'partner.rejected',
          {
            title: 'Partner Application Rejected',
            message: `Your partner application was rejected.${reason ? ` Reason: ${reason}` : ''}`,
            reason: reason || 'Not specified',
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send partner rejection notification: ${this.formatError(err)}`,
        );
      }
    }
  }

  async getProfile(userId: string, requestedOrgId?: string) {
    const { user, profile, organizationId, organizationName, orgRole } =
      await this.resolvePartnerScope(userId, requestedOrgId, {
        allowMemberWithoutPartnerProfile: true,
      });

    return {
      id: profile?.id ?? user?.id ?? userId,
      companyName: profile?.companyName ?? organizationName ?? null,
      status: profile?.status ?? null,
      avatar: profile?.avatar ?? null,
      address: profile?.address ?? null,
      name: user?.name ?? profile?.user?.name ?? null,
      email: user?.email ?? profile?.user?.email ?? null,
      phone: user?.phone ?? profile?.user?.phone ?? null,
      organizationId,
      organizationName,
      orgRole,
    };
  }

  async updateProfile(
    userId: string,
    body: UpdatePartnerProfileInput,
    requestedOrgId?: string,
  ): Promise<{ message: string }> {
    const { user, profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId, requestedOrgId, {
        allowMemberWithoutPartnerProfile: true,
      });

    if (orgRole === OrganizationRole.VIEWER) {
      throw new ForbiddenException(
        'VIEWER role has read-only access and cannot update profile details.',
      );
    }

    const targetUser = user ?? profile?.user ?? null;
    if (body.name !== undefined && targetUser) {
      targetUser.name = body.name;
      await this.userRepo.save(targetUser);
    }

    if (profile) {
      if (body.address !== undefined) profile.address = body.address;
      if (body.avatar !== undefined) profile.avatar = body.avatar;
      await this.partnerRepo.save(profile);
    }

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_PROFILE_UPDATED',
        entityType: profile ? 'PartnerProfile' : 'User',
        entityId: profile?.id ?? userId,
        metadata: {
          updatedFields: (['address', 'avatar', 'name'] as const).filter(
            (k) => body[k] !== undefined,
          ),
        },
      });
    }

    return { message: 'Profile updated successfully' };
  }

  async getProfileStats(userId: string, requestedOrgId?: string) {
    const { profile, organizationId } = await this.resolvePartnerScope(
      userId,
      requestedOrgId,
      { allowMemberWithoutPartnerProfile: true },
    );
    const assets = await this.findScopedAssetsForProfile(
      profile,
      organizationId,
    );

    const totalAssets = assets.length;
    const totalFunding = assets.reduce(
      (sum, a) => sum + (Number(a.totalValue) || 0),
      0,
    );

    const totalInvestors =
      totalFunding > 0 ? Math.floor(totalFunding / 10000) : 0;

    return {
      totalAssets,
      totalFunding,
      totalInvestors,
    };
  }

  async uploadAvatar(
    userId: string,
    file: Express.Multer.File,
    requestedOrgId?: string,
  ): Promise<{ url: string }> {
    const { profile, organizationId, orgRole } = await this.resolvePartnerScope(
      userId,
      requestedOrgId,
      { allowMemberWithoutPartnerProfile: true },
    );

    if (orgRole === OrganizationRole.VIEWER) {
      throw new ForbiddenException(
        'VIEWER role has read-only access and cannot upload files.',
      );
    }

    if (!file) {
      throw new BadRequestException('No file uploaded');
    }

    const ext = file.originalname.split('.').pop();
    const safeName = `${uuid()}-${Date.now()}.${ext}`;

    const cleanFile: Express.Multer.File = {
      ...file,
      originalname: safeName,
    };

    const avatarUrl = await this.storageService.uploadFile(
      cleanFile,
      'partner/avatars',
    );

    if (profile) {
      profile.avatar = avatarUrl;
      await this.partnerRepo.save(profile);
    }

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_AVATAR_UPDATED',
        entityType: profile ? 'PartnerProfile' : 'User',
        entityId: profile?.id ?? userId,
      });
    }

    return {
      url: avatarUrl,
    };
  }

  async countPartners(): Promise<number> {
    return this.partnerRepo.count();
  }

  async findAllPending(): Promise<PartnerProfile[]> {
    return this.partnerRepo.find({
      where: {
        status: PartnerStatus.PENDING,
      },
      relations: ['user'],
    });
  }

  async uploadBusinessDocs(
    userId: string,
    files: BusinessDocsFiles,
    requestedOrgId?: string,
  ): Promise<{ message: string; status: PartnerStatus }> {
    const { profile, organizationId, orgRole } = await this.resolvePartnerScope(
      userId,
      requestedOrgId,
    );
    if (!profile) {
      throw new NotFoundException('Partner profile not found');
    }

    this.assertOrgRole(
      orgRole,
      PARTNER_DOC_EDITOR_ROLES,
      'upload business compliance documents',
    );

    if (profile.status === PartnerStatus.APPROVED) {
      throw new BadRequestException('Profile already approved');
    }

    let crUrl = profile.commercialRegistration;
    let taxUrl = profile.amlPolicy;

    try {
      if (files?.crDocument?.[0]) {
        crUrl = await this.storageService.uploadFile(
          files.crDocument[0],
          'partners/cr',
        );
      }
      if (files?.taxDocument?.[0]) {
        taxUrl = await this.storageService.uploadFile(
          files.taxDocument[0],
          'partners/tax',
        );
      }
    } catch (error: unknown) {
      throw new BadRequestException(
        `Failed to upload documents to S3: ${this.formatError(error)}`,
      );
    }

    profile.commercialRegistration = crUrl;
    profile.amlPolicy = taxUrl;
    profile.status = PartnerStatus.PENDING;

    await this.partnerRepo.save(profile);

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_BUSINESS_DOCS_UPLOADED',
        entityType: 'PartnerProfile',
        entityId: profile.id,
        metadata: {
          hasCrDocument: Boolean(files?.crDocument?.[0]),
          hasTaxDocument: Boolean(files?.taxDocument?.[0]),
        },
      });
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'partner.docs_uploaded',
        {
          title: 'Business Documents Uploaded',
          message:
            'Your commercial registration and tax documents have been submitted for review.',
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send partner docs uploaded notification: ${this.formatError(err)}`,
      );
    }

    return {
      message: 'Business documents uploaded successfully',
      status: profile.status,
    };
  }
}
