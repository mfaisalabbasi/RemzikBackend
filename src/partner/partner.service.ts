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
import { v4 as uuid } from 'uuid';

interface PartnerScope {
  profile: PartnerProfile;
  organizationId: string | null;
  orgRole: OrganizationRole | null;
}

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

    private readonly storageService: StorageService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private async resolvePartnerScope(userId: string): Promise<PartnerScope> {
    const activeOrg = await this.orgService.getActiveMembershipForUser(userId);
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

    if (!profile) {
      throw new NotFoundException('Partner profile not found');
    }

    return {
      profile,
      organizationId: activeOrg?.organization.id ?? null,
      orgRole: activeOrg?.membership.role ?? null,
    };
  }

  private assertOrgRole(
    orgRole: OrganizationRole | null,
    allowed: OrganizationRole[],
    actionLabel: string,
  ) {
    if (orgRole && !allowed.includes(orgRole)) {
      throw new ForbiddenException(
        `Role ${orgRole} cannot ${actionLabel}. Required: ${allowed.join(', ')}.`,
      );
    }
  }

  private async findScopedAssetsForProfile(
    profile: PartnerProfile,
    organizationId: string | null,
  ): Promise<Asset[]> {
    if (organizationId) {
      return this.assetRepo.find({
        where: [
          { organizationId },
          { partner: { id: profile.id }, organizationId: IsNull() },
        ],
      });
    }

    return this.assetRepo.find({
      where: { partner: { id: profile.id } },
    });
  }

  async createProfile(
    userId: string,
    dto: CreatePartnerProfileDto,
    manager?: EntityManager,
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
      user: { id: userId },
    });

    const savedProfile = await repo.save(profile);

    // Ensure an active organization exists for this partner user if none yet
    const activeOrg = await this.orgService.getActiveMembershipForUser(userId);
    if (!activeOrg) {
      try {
        await this.orgService.createOrganization(userId, {
          legalName: dto.companyName,
          tradingName: dto.companyName,
        });
      } catch (err) {
        this.logger.warn(
          `Could not auto-provision organization for partner ${userId}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    // 🛡️ NOTIFICATION: Inform partner profile submitted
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
    } catch (err) {
      this.logger.error(`Failed to send partner creation notification: ${err}`);
    }

    return savedProfile;
  }

  async getMyProfile(userId: string): Promise<PartnerProfile> {
    const { profile } = await this.resolvePartnerScope(userId);
    return profile;
  }

  async updateCompany(
    userId: string,
    dto: UpdatePartnerCompanyDto,
  ): Promise<PartnerProfile> {
    const { profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId);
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

  async updateStatus(id: string, status: PartnerStatus) {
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

  async approve(partnerId: string) {
    const partner = await this.partnerRepo.findOne({
      where: { id: partnerId },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException('Partner not found');

    partner.status = PartnerStatus.APPROVED;
    await this.partnerRepo.save(partner);

    // 🛡️ NOTIFICATION: Inform partner account approved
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
      } catch (err) {
        this.logger.error(
          `Failed to send partner approval notification: ${err}`,
        );
      }
    }
  }

  async reject(partnerId: string, reason?: string) {
    const partner = await this.partnerRepo.findOne({
      where: { id: partnerId },
      relations: ['user'],
    });
    if (!partner) throw new NotFoundException('Partner not found');

    partner.status = PartnerStatus.REJECTED;
    await this.partnerRepo.save(partner);

    // 🛡️ NOTIFICATION: Inform partner account rejected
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
      } catch (err) {
        this.logger.error(
          `Failed to send partner rejection notification: ${err}`,
        );
      }
    }
  }

  async getProfile(userId: string) {
    const { profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId);

    return {
      id: profile.id,
      companyName: profile.companyName,
      status: profile.status,
      avatar: profile.avatar || null,
      address: profile.address || null,
      name: profile.user?.name,
      email: profile.user?.email,
      phone: profile.user?.phone,
      organizationId,
      orgRole,
    };
  }

  async updateProfile(userId: string, body: any) {
    const { profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId);

    if (orgRole === OrganizationRole.VIEWER) {
      throw new ForbiddenException(
        'VIEWER role has read-only access and cannot update profile details.',
      );
    }

    if (body.address) profile.address = body.address;
    if (body.avatar) profile.avatar = body.avatar;
    if (body.name && profile.user) profile.user.name = body.name;

    await this.partnerRepo.save(profile);

    if (body.name && profile.user) {
      await this.partnerRepo.manager.save(profile.user);
    }

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_PROFILE_UPDATED',
        entityType: 'PartnerProfile',
        entityId: profile.id,
        metadata: {
          updatedFields: ['address', 'avatar', 'name'].filter(
            (k) => body[k] !== undefined,
          ),
        },
      });
    }

    return { message: 'Profile updated successfully' };
  }

  async getProfileStats(userId: string) {
    const { profile, organizationId } = await this.resolvePartnerScope(userId);
    const assets = await this.findScopedAssetsForProfile(
      profile,
      organizationId,
    );

    const totalAssets = assets.length;
    const totalFunding = assets.reduce(
      (sum, a: any) => sum + (Number(a.totalValue) || 0),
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

  async uploadAvatar(userId: string, file: Express.Multer.File) {
    const { profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId);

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

    const cleanFile = {
      ...file,
      originalname: safeName,
    };

    const avatarUrl = await this.storageService.uploadFile(
      cleanFile as Express.Multer.File,
      'partner/avatars',
    );

    profile.avatar = avatarUrl;
    await this.partnerRepo.save(profile);

    if (organizationId) {
      await this.auditService.record({
        organizationId,
        actorUserId: userId,
        actorOrgRole: orgRole,
        action: 'PARTNER_AVATAR_UPDATED',
        entityType: 'PartnerProfile',
        entityId: profile.id,
      });
    }

    return {
      url: avatarUrl,
    };
  }

  async countPartners(): Promise<number> {
    return await this.partnerRepo.count();
  }

  async findAllPending() {
    return this.partnerRepo.find({
      where: {
        status: PartnerStatus.PENDING,
      },
      relations: ['user'],
    });
  }

  async uploadBusinessDocs(userId: string, files: any) {
    const { profile, organizationId, orgRole } =
      await this.resolvePartnerScope(userId);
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
    } catch (error) {
      throw new BadRequestException('Failed to upload documents to S3');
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

    // 🛡️ NOTIFICATION: Inform partner documents uploaded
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
    } catch (err) {
      this.logger.error(
        `Failed to send partner docs uploaded notification: ${err}`,
      );
    }

    return {
      message: 'Business documents uploaded successfully',
      status: profile.status,
    };
  }
}
