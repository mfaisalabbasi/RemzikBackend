import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import * as crypto from 'crypto';
import * as nodemailer from 'nodemailer';
import { ConfigService } from '@nestjs/config';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { Organization } from './entities/organization.entity';
import { OrganizationMember } from './entities/organization-member.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { OrganizationInvitationStatus } from './enums/organization-invitation.enum';
import {
  OrganizationMemberStatus,
  OrganizationRole,
  OrganizationVerificationStatus,
} from './enums/organization.enums';
import {
  CreateOrganizationDto,
  InviteMemberDto,
  UpdateMemberRoleDto,
  UpdateMemberStatusDto,
  UpdateOrganizationDto,
} from './dto/organization.dto';
import { OrganizationAuditService } from './audit.service';
import { User } from 'src/user/user.entity';
import { UserRole } from 'src/user/enums/user-role.enum';
import { PartnerProfile } from 'src/partner/partner.entity';
import { PartnerStatus } from 'src/partner/enums/partner-status.enum';
import { KycProfile } from 'src/kyc/kyc.entity';
import { KycStatus } from 'src/kyc/enums/kyc-status.enum';

@Injectable()
export class OrganizationService {
  private readonly logger = new Logger(OrganizationService.name);
  private readonly selectedOrgByUser = new Map<string, string>();

  constructor(
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(OrganizationMember)
    private readonly memberRepo: Repository<OrganizationMember>,
    @InjectRepository(OrganizationInvitation)
    private readonly invitationRepo: Repository<OrganizationInvitation>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    @InjectRepository(KycProfile)
    private readonly kycRepo: Repository<KycProfile>,
    private readonly dataSource: DataSource,
    private readonly auditService: OrganizationAuditService,
    private readonly configService: ConfigService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  private hashToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
  }

  private generateRawToken(): string {
    return crypto.randomBytes(32).toString('hex');
  }

  private buildInvitationUrl(rawToken: string): string {
    const baseUrl =
      this.configService.get<string>('FRONTEND_URL') ||
      this.configService.get<string>('NEXT_PUBLIC_APP_URL');
    if (!baseUrl) {
      throw new BadRequestException(
        'FRONTEND_URL is not configured; cannot generate invitation link.',
      );
    }
    return `${baseUrl.replace(/\/+$/, '')}/invitations/accept?token=${encodeURIComponent(rawToken)}`;
  }

  private async isUserVerified(
    userId?: string | null,
    email?: string | null,
  ): Promise<boolean> {
    let user: User | null = null;
    if (userId) {
      user = await this.userRepo.findOne({ where: { id: userId } });
    }
    if (!user && email) {
      user = await this.userRepo.findOne({
        where: { email: this.normalizeEmail(email) },
      });
    }
    if (!user) {
      return false;
    }

    if (user.isVerified === true) {
      return true;
    }

    const kyc = await this.kycRepo.findOne({
      where: { user: { id: user.id } },
      order: { createdAt: 'DESC' },
    });
    return kyc?.status === KycStatus.APPROVED;
  }

  private async assertCanModifyAdminTarget(
    actorUserId: string,
    targetMember: OrganizationMember,
  ): Promise<void> {
    if (targetMember.role !== OrganizationRole.ORG_ADMIN) {
      return;
    }

    const targetIsVerified = await this.isUserVerified(
      targetMember.userId,
      targetMember.invitedEmail,
    );
    if (!targetIsVerified) {
      return;
    }

    const actorIsVerified = await this.isUserVerified(actorUserId);
    if (!actorIsVerified) {
      throw new ForbiddenException(
        'Only a verified ORG_ADMIN can modify or remove a verified ORG_ADMIN.',
      );
    }
  }

  private async deactivateOrphanedStaffUser(
    manager: EntityManager,
    userId: string | null | undefined,
  ): Promise<boolean> {
    if (!userId) {
      return false;
    }

    const memberRepo = manager.getRepository(OrganizationMember);
    const partnerRepo = manager.getRepository(PartnerProfile);
    const userRepo = manager.getRepository(User);

    const remainingActiveMemberships = await memberRepo.count({
      where: {
        userId,
        status: OrganizationMemberStatus.ACTIVE,
      },
    });
    if (remainingActiveMemberships > 0) {
      return false;
    }

    const partnerProfile = await partnerRepo.findOne({
      where: { user: { id: userId } },
    });
    if (partnerProfile) {
      return false;
    }

    const user = await userRepo.findOne({ where: { id: userId } });
    if (!user) {
      return false;
    }

    user.isActive = false;
    await userRepo.save(user);
    this.selectedOrgByUser.delete(userId);
    return true;
  }

  private async sendInvitationEmail(params: {
    toEmail: string;
    organizationName: string;
    role: OrganizationRole;
    invitationUrl: string;
    expiresAt: Date;
    recipientUserId?: string | null;
  }): Promise<void> {
    if (params.recipientUserId) {
      try {
        await this.notificationOrchestrator.buildAndSave(
          params.recipientUserId,
          'organization.invitation_received',
          {
            title: `Invitation to ${params.organizationName}`,
            message: `You were invited to join ${params.organizationName} as ${params.role}.`,
            invitationUrl: params.invitationUrl,
            expiresAt: params.expiresAt,
            timestamp: new Date(),
          },
        );
      } catch (notifErr: unknown) {
        this.logger.error(
          `Failed to create in-app invitation notification: ${this.formatError(notifErr)}`,
        );
      }
    }

    const smtpUser =
      this.configService.get<string>('SMTP_USER') || process.env.SMTP_USER;
    const smtpPass =
      this.configService.get<string>('SMTP_PASS') || process.env.SMTP_PASS;
    const smtpHost =
      this.configService.get<string>('SMTP_HOST') ||
      process.env.SMTP_HOST ||
      'smtp.gmail.com';
    const smtpPort = Number(
      this.configService.get<string>('SMTP_PORT') ||
        process.env.SMTP_PORT ||
        465,
    );

    if (!smtpUser || !smtpPass) {
      this.logger.warn(
        `[DEV / UNCONFIGURED SMTP] Invitation URL for ${params.toEmail}: ${params.invitationUrl}`,
      );
      throw new BadRequestException(
        'Email delivery credentials (SMTP_USER / SMTP_PASS) are not configured.',
      );
    }

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpPort === 465,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
    });

    await transporter.sendMail({
      from: `"Remzik Protocol" <${smtpUser}>`,
      to: params.toEmail,
      subject: `Invitation to join ${params.organizationName} on Remzik Protocol`,
      text: `You have been invited to join ${params.organizationName} as ${params.role}. Open this link to review and accept: ${params.invitationUrl} (expires ${params.expiresAt.toISOString()}).`,
      html: `
        <div style="font-family: Arial, sans-serif; padding: 20px; background-color: #020B07; color: #F0FDF4; border-radius: 10px;">
          <h2 style="color: #34D399; margin-top: 0;">Organization Invitation</h2>
          <p>You have been invited to join <strong>${params.organizationName}</strong> on Remzik Protocol with the role <strong>${params.role}</strong>.</p>
          <p style="margin: 20px 0;">
            <a href="${params.invitationUrl}" style="display: inline-block; padding: 12px 20px; background-color: #059669; color: #ffffff; text-decoration: none; border-radius: 8px; font-weight: bold;">
              Review &amp; Respond to Invitation
            </a>
          </p>
          <p style="color: #94A3B8; font-size: 12px;">This invitation expires on ${params.expiresAt.toUTCString()}. If you did not expect this invitation, you can ignore or decline it.</p>
        </div>
      `,
    });

    this.logger.log(
      `Dispatched organization invitation email to ${params.toEmail} for ${params.organizationName}`,
    );
  }

  async getActiveMembershipForUser(
    userId: string,
    requestedOrgId?: string,
  ): Promise<{
    organization: Organization;
    membership: OrganizationMember;
  } | null> {
    const memberships = await this.memberRepo.find({
      where: {
        userId,
        status: OrganizationMemberStatus.ACTIVE,
      },
      relations: ['organization'],
      order: { createdAt: 'ASC' },
    });

    if (!memberships.length) {
      return null;
    }

    const cleanRequestedId = requestedOrgId?.trim() || undefined;
    const targetOrgId = cleanRequestedId || this.selectedOrgByUser.get(userId);
    const chosen =
      (targetOrgId &&
        memberships.find((m) => m.organizationId === targetOrgId)) ||
      memberships[0];

    if (!chosen || !chosen.organization) {
      return null;
    }

    return {
      organization: chosen.organization,
      membership: chosen,
    };
  }

  private async requireMembershipWithRoles(
    userId: string,
    allowedRoles: OrganizationRole[],
    requestedOrgId?: string,
  ): Promise<{
    organization: Organization;
    membership: OrganizationMember;
  }> {
    const active = await this.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );
    if (!active) {
      throw new NotFoundException(
        'No active organization membership found for this user.',
      );
    }

    if (!allowedRoles.includes(active.membership.role)) {
      throw new ForbiddenException(
        `Action requires one of the following organization roles: ${allowedRoles.join(', ')}.`,
      );
    }

    return active;
  }

  async getOrganizationContext(userId: string, requestedOrgId?: string) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    const [memberships, existingPartner] = await Promise.all([
      this.memberRepo.find({
        where: { userId },
        relations: ['organization'],
        order: { createdAt: 'ASC' },
      }),
      this.partnerRepo.findOne({
        where: { user: { id: userId } },
      }),
    ]);

    const activeList = memberships.filter(
      (m) => m.status === OrganizationMemberStatus.ACTIVE && m.organization,
    );

    const active = await this.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );

    return {
      user: {
        id: user.id,
        email: user.email,
        platformRole: user.role ?? null,
      },
      hasPartnerProfile: Boolean(existingPartner),
      canCreateOrganization: Boolean(existingPartner),
      activeOrganizationId: active?.organization.id ?? null,
      organizations: activeList.map((m) => ({
        organizationId: m.organizationId,
        organizationName: m.organization.legalName,
        role: m.role,
        status: m.status,
      })),
    };
  }

  async selectOrganizationContext(userId: string, organizationId: string) {
    const membership = await this.memberRepo.findOne({
      where: {
        userId,
        organizationId,
        status: OrganizationMemberStatus.ACTIVE,
      },
      relations: ['organization'],
    });

    if (!membership || !membership.organization) {
      throw new ForbiddenException(
        'You do not have an active membership in the selected organization.',
      );
    }

    this.selectedOrgByUser.set(userId, organizationId);

    return {
      activeOrganizationId: organizationId,
      organization: membership.organization,
      currentRole: membership.role,
      currentMemberId: membership.id,
    };
  }

  async getMyOrganization(userId: string, requestedOrgId?: string) {
    const active = await this.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );
    if (!active) {
      return null;
    }

    const memberships = await this.memberRepo.find({
      where: {
        userId,
        status: OrganizationMemberStatus.ACTIVE,
      },
      relations: ['organization'],
      order: { createdAt: 'ASC' },
    });

    return {
      organization: active.organization,
      currentRole: active.membership.role,
      currentMemberId: active.membership.id,
      organizations: memberships
        .filter((m) => Boolean(m.organization))
        .map((m) => ({
          organizationId: m.organizationId,
          organizationName: m.organization.legalName,
          role: m.role,
          status: m.status,
        })),
    };
  }

  async createOrganization(userId: string, dto: CreateOrganizationDto) {
    const user = await this.userRepo.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found.');
    }

    const existingOwned = await this.memberRepo.findOne({
      where: {
        userId,
        role: OrganizationRole.ORG_ADMIN,
        status: OrganizationMemberStatus.ACTIVE,
      },
    });
    if (existingOwned) {
      throw new ConflictException(
        'User already administers an active organization.',
      );
    }

    const existingPartner = await this.partnerRepo.findOne({
      where: { user: { id: userId } },
    });

    if (!existingPartner) {
      throw new ForbiddenException(
        'Only registered partners can create an institutional organization.',
      );
    }

    const result = await this.dataSource.transaction(async (manager) => {
      const orgRepo = manager.getRepository(Organization);
      const memberRepo = manager.getRepository(OrganizationMember);

      const initialVerificationStatus =
        existingPartner.status === PartnerStatus.APPROVED
          ? OrganizationVerificationStatus.VERIFIED
          : OrganizationVerificationStatus.UNVERIFIED;

      const org = orgRepo.create({
        legalName: dto.legalName.trim(),
        tradingName: dto.tradingName?.trim() || null,
        jurisdiction: (dto.jurisdiction || 'SA').trim().toUpperCase(),
        defaultCurrency: (dto.defaultCurrency || 'SAR').trim().toUpperCase(),
        registrationNumber: dto.registrationNumber?.trim() || null,
        taxIdentifier: dto.taxIdentifier?.trim() || null,
        registeredAddress: dto.registeredAddress?.trim() || null,
        legacyPartnerId: existingPartner.id,
        verificationStatus: initialVerificationStatus,
      });

      const savedOrg = await orgRepo.save(org);

      const ownerMember = memberRepo.create({
        organizationId: savedOrg.id,
        userId: user.id,
        invitedEmail: this.normalizeEmail(user.email),
        role: OrganizationRole.ORG_ADMIN,
        status: OrganizationMemberStatus.ACTIVE,
        invitedByUserId: user.id,
        joinedAt: new Date(),
      });

      const savedMember = await memberRepo.save(ownerMember);
      return { savedOrg, savedMember };
    });

    this.selectedOrgByUser.set(user.id, result.savedOrg.id);

    await this.auditService.record({
      organizationId: result.savedOrg.id,
      actorUserId: user.id,
      actorOrgRole: OrganizationRole.ORG_ADMIN,
      action: 'ORGANIZATION_CREATED',
      entityType: 'Organization',
      entityId: result.savedOrg.id,
      metadata: {
        legalName: result.savedOrg.legalName,
        jurisdiction: result.savedOrg.jurisdiction,
        defaultCurrency: result.savedOrg.defaultCurrency,
        legacyPartnerId: result.savedOrg.legacyPartnerId,
        verificationStatus: result.savedOrg.verificationStatus,
      },
    });

    this.logger.log(
      `Organization ${result.savedOrg.id} created by user ${userId} as ORG_ADMIN`,
    );

    return {
      organization: result.savedOrg,
      currentRole: result.savedMember.role,
      currentMemberId: result.savedMember.id,
    };
  }

  async updateOrganization(
    userId: string,
    dto: UpdateOrganizationDto,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    if (dto.legalName !== undefined) {
      const trimmed = dto.legalName.trim();
      if (!trimmed) {
        throw new BadRequestException('Legal name cannot be empty.');
      }
      organization.legalName = trimmed;
    }
    if (dto.tradingName !== undefined) {
      organization.tradingName = dto.tradingName?.trim() || null;
    }
    if (dto.jurisdiction !== undefined) {
      organization.jurisdiction = dto.jurisdiction.trim().toUpperCase();
    }
    if (dto.defaultCurrency !== undefined) {
      organization.defaultCurrency = dto.defaultCurrency.trim().toUpperCase();
    }
    if (dto.registrationNumber !== undefined) {
      organization.registrationNumber = dto.registrationNumber?.trim() || null;
    }
    if (dto.taxIdentifier !== undefined) {
      organization.taxIdentifier = dto.taxIdentifier?.trim() || null;
    }
    if (dto.registeredAddress !== undefined) {
      organization.registeredAddress = dto.registeredAddress?.trim() || null;
    }

    const updated = await this.orgRepo.save(organization);

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'ORGANIZATION_UPDATED',
      entityType: 'Organization',
      entityId: organization.id,
      metadata: {
        updatedFields: Object.keys(dto).filter(
          (k) => (dto as Record<string, unknown>)[k] !== undefined,
        ),
      },
    });

    return { organization: updated };
  }

  async listMembers(userId: string, requestedOrgId?: string) {
    const { organization } = await this.requireMembershipWithRoles(
      userId,
      [
        OrganizationRole.ORG_ADMIN,
        OrganizationRole.ORIGINATOR,
        OrganizationRole.COMPLIANCE,
        OrganizationRole.FINANCE,
        OrganizationRole.VIEWER,
      ],
      requestedOrgId,
    );

    const [members, pendingInvites] = await Promise.all([
      this.memberRepo.find({
        where: { organizationId: organization.id },
        relations: ['user'],
        order: { createdAt: 'ASC' },
      }),
      this.invitationRepo.find({
        where: {
          organizationId: organization.id,
          status: OrganizationInvitationStatus.PENDING,
        },
        order: { createdAt: 'DESC' },
      }),
    ]);

    const inviteByEmail = new Map(
      pendingInvites.map((inv) => [this.normalizeEmail(inv.invitedEmail), inv]),
    );

    return members.map((m) => {
      const email = this.normalizeEmail(m.user?.email || m.invitedEmail);
      const pending = inviteByEmail.get(email);
      return {
        id: m.id,
        organizationId: m.organizationId,
        userId: m.userId,
        email: m.user?.email || m.invitedEmail,
        name: m.user?.name || null,
        role: m.role,
        status: m.status,
        joinedAt: m.joinedAt,
        createdAt: m.createdAt,
        pendingInvitationId: pending?.id ?? null,
        invitationExpiresAt: pending?.expiresAt ?? null,
      };
    });
  }

  async inviteMember(
    userId: string,
    dto: InviteMemberDto,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    const normalizedEmail = this.normalizeEmail(dto.email);

    const matchedUser = await this.userRepo.findOne({
      where: { email: normalizedEmail },
    });

    if (
      matchedUser &&
      (matchedUser.role === UserRole.INVESTOR ||
        matchedUser.role === UserRole.PARTNER)
    ) {
      throw new BadRequestException(
        `Cannot invite ${normalizedEmail}: accounts already registered as ${matchedUser.role} on Remzik cannot be invited as organization members.`,
      );
    }

    const existingMember = await this.memberRepo.findOne({
      where: {
        organizationId: organization.id,
        invitedEmail: normalizedEmail,
      },
    });

    if (existingMember?.status === OrganizationMemberStatus.ACTIVE) {
      throw new ConflictException(
        'This email is already an active member of this organization.',
      );
    }

    const existingPendingInvite = await this.invitationRepo.findOne({
      where: {
        organizationId: organization.id,
        invitedEmail: normalizedEmail,
        status: OrganizationInvitationStatus.PENDING,
      },
    });

    if (existingPendingInvite && existingPendingInvite.expiresAt > new Date()) {
      throw new ConflictException(
        'A pending invitation already exists for this email. Use Resend or Revoke instead.',
      );
    }

    const ttlHours = Number(
      this.configService.get<string>('ORG_INVITATION_TTL_HOURS') || '72',
    );
    const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
    const rawToken = this.generateRawToken();
    const invitationUrl = this.buildInvitationUrl(rawToken);

    const txResult = await this.dataSource.transaction(async (manager) => {
      const inviteRepo = manager.getRepository(OrganizationInvitation);
      const memberRepo = manager.getRepository(OrganizationMember);

      if (existingPendingInvite) {
        existingPendingInvite.status = OrganizationInvitationStatus.EXPIRED;
        await inviteRepo.save(existingPendingInvite);
      }

      const invitation = inviteRepo.create({
        organizationId: organization.id,
        invitedEmail: normalizedEmail,
        role: dto.role,
        status: OrganizationInvitationStatus.PENDING,
        tokenHash: this.hashToken(rawToken),
        invitedByUserId: userId,
        expiresAt,
        acceptedAt: null,
        declinedAt: null,
        revokedAt: null,
        acceptedByUserId: null,
      });
      const savedInvite = await inviteRepo.save(invitation);

      let savedMember: OrganizationMember;
      if (existingMember) {
        existingMember.role = dto.role;
        existingMember.status = OrganizationMemberStatus.INVITED;
        existingMember.invitedByUserId = userId;
        existingMember.userId = matchedUser?.id || null;
        existingMember.joinedAt = null;
        savedMember = await memberRepo.save(existingMember);
      } else {
        const created = memberRepo.create({
          organizationId: organization.id,
          userId: matchedUser?.id || null,
          invitedEmail: normalizedEmail,
          role: dto.role,
          status: OrganizationMemberStatus.INVITED,
          invitedByUserId: userId,
          joinedAt: null,
        });
        savedMember = await memberRepo.save(created);
      }

      return { savedMember, savedInvite };
    });

    await this.sendInvitationEmail({
      toEmail: normalizedEmail,
      organizationName: organization.legalName,
      role: dto.role,
      invitationUrl,
      expiresAt,
      recipientUserId: matchedUser?.id ?? null,
    });

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'MEMBER_INVITED',
      entityType: 'OrganizationInvitation',
      entityId: txResult.savedInvite.id,
      metadata: {
        invitedEmail: normalizedEmail,
        role: dto.role,
        expiresAt: expiresAt.toISOString(),
      },
    });

    return {
      member: txResult.savedMember,
      invitation: {
        id: txResult.savedInvite.id,
        invitedEmail: txResult.savedInvite.invitedEmail,
        role: txResult.savedInvite.role,
        status: txResult.savedInvite.status,
        expiresAt: txResult.savedInvite.expiresAt,
      },
    };
  }

  async previewInvitation(rawToken: string) {
    if (!rawToken || !rawToken.trim()) {
      throw new BadRequestException('Invitation token is required.');
    }
    const tokenHash = this.hashToken(rawToken.trim());
    const invitation = await this.invitationRepo.findOne({
      where: { tokenHash },
      relations: ['organization'],
    });

    if (!invitation) {
      throw new NotFoundException('Invalid invitation token.');
    }

    const isExpired =
      invitation.status === OrganizationInvitationStatus.EXPIRED ||
      invitation.expiresAt <= new Date();

    return {
      id: invitation.id,
      organizationId: invitation.organizationId,
      organizationName: invitation.organization?.legalName ?? 'Organization',
      jurisdiction: invitation.organization?.jurisdiction ?? null,
      invitedEmail: invitation.invitedEmail,
      role: invitation.role,
      status: isExpired
        ? OrganizationInvitationStatus.EXPIRED
        : invitation.status,
      expiresAt: invitation.expiresAt,
      isValid:
        !isExpired &&
        invitation.status === OrganizationInvitationStatus.PENDING,
    };
  }

  async acceptInvitation(rawToken: string, authenticatedUserId: string) {
    const tokenHash = this.hashToken(rawToken.trim());

    const acceptedResult = await this.dataSource.transaction(
      async (manager) => {
        const inviteRepo = manager.getRepository(OrganizationInvitation);
        const memberRepo = manager.getRepository(OrganizationMember);
        const userRepo = manager.getRepository(User);

        const invitation = await inviteRepo.findOne({
          where: { tokenHash },
          relations: ['organization'],
        });
        if (!invitation) {
          throw new NotFoundException('Invalid invitation token.');
        }

        if (invitation.status !== OrganizationInvitationStatus.PENDING) {
          throw new BadRequestException(
            `Invitation cannot be accepted (status: ${invitation.status}).`,
          );
        }

        if (invitation.expiresAt <= new Date()) {
          invitation.status = OrganizationInvitationStatus.EXPIRED;
          await inviteRepo.save(invitation);
          throw new BadRequestException('This invitation has expired.');
        }

        const user = await userRepo.findOne({
          where: { id: authenticatedUserId },
        });
        if (!user || !user.email) {
          throw new ForbiddenException('Authenticated user email is missing.');
        }

        if (
          this.normalizeEmail(user.email) !==
          this.normalizeEmail(invitation.invitedEmail)
        ) {
          throw new ForbiddenException(
            'This invitation was sent to a different email address than your signed-in account.',
          );
        }

        invitation.status = OrganizationInvitationStatus.ACCEPTED;
        invitation.acceptedAt = new Date();
        invitation.acceptedByUserId = user.id;
        await inviteRepo.save(invitation);

        let member = await memberRepo.findOne({
          where: {
            organizationId: invitation.organizationId,
            userId: user.id,
          },
        });
        if (!member) {
          member = await memberRepo.findOne({
            where: {
              organizationId: invitation.organizationId,
              invitedEmail: this.normalizeEmail(invitation.invitedEmail),
            },
          });
        }

        if (member) {
          member.userId = user.id;
          member.role = invitation.role;
          member.status = OrganizationMemberStatus.ACTIVE;
          member.joinedAt = member.joinedAt ?? new Date();
        } else {
          member = memberRepo.create({
            organizationId: invitation.organizationId,
            userId: user.id,
            invitedEmail: this.normalizeEmail(invitation.invitedEmail),
            role: invitation.role,
            status: OrganizationMemberStatus.ACTIVE,
            invitedByUserId: invitation.invitedByUserId,
            joinedAt: new Date(),
          });
        }

        const savedMember = await memberRepo.save(member);

        return {
          invitation,
          savedMember,
          userId: user.id,
        };
      },
    );

    this.selectedOrgByUser.set(
      acceptedResult.userId,
      acceptedResult.invitation.organizationId,
    );

    await this.auditService.record({
      organizationId: acceptedResult.invitation.organizationId,
      actorUserId: acceptedResult.userId,
      actorOrgRole: acceptedResult.savedMember.role,
      action: 'INVITATION_ACCEPTED',
      entityType: 'OrganizationMember',
      entityId: acceptedResult.savedMember.id,
      metadata: {
        invitationId: acceptedResult.invitation.id,
        role: acceptedResult.savedMember.role,
      },
    });

    return {
      organizationId: acceptedResult.invitation.organizationId,
      organizationName: acceptedResult.invitation.organization?.legalName,
      membershipId: acceptedResult.savedMember.id,
      role: acceptedResult.savedMember.role,
      status: acceptedResult.savedMember.status,
    };
  }

  async declineInvitation(rawToken: string, authenticatedUserId: string) {
    const tokenHash = this.hashToken(rawToken.trim());
    const invitation = await this.invitationRepo.findOne({
      where: { tokenHash },
    });
    if (!invitation) {
      throw new NotFoundException('Invalid invitation token.');
    }
    if (invitation.status !== OrganizationInvitationStatus.PENDING) {
      throw new BadRequestException(
        `Invitation is already ${invitation.status}.`,
      );
    }

    const user = await this.userRepo.findOne({
      where: { id: authenticatedUserId },
    });
    if (
      !user?.email ||
      this.normalizeEmail(user.email) !==
        this.normalizeEmail(invitation.invitedEmail)
    ) {
      throw new ForbiddenException(
        'You can only decline an invitation addressed to your signed-in email.',
      );
    }

    invitation.status = OrganizationInvitationStatus.DECLINED;
    invitation.declinedAt = new Date();
    await this.invitationRepo.save(invitation);

    await this.auditService.record({
      organizationId: invitation.organizationId,
      actorUserId: authenticatedUserId,
      actorOrgRole: invitation.role,
      action: 'INVITATION_DECLINED',
      entityType: 'OrganizationInvitation',
      entityId: invitation.id,
      metadata: { invitedEmail: invitation.invitedEmail },
    });

    return { status: invitation.status };
  }

  async resendInvitation(
    userId: string,
    invitationId: string,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    const existing = await this.invitationRepo.findOne({
      where: { id: invitationId, organizationId: organization.id },
    });
    if (!existing) {
      throw new NotFoundException('Invitation not found in this organization.');
    }
    if (existing.status === OrganizationInvitationStatus.ACCEPTED) {
      throw new BadRequestException('Invitation has already been accepted.');
    }

    const normalizedEmail = this.normalizeEmail(existing.invitedEmail);
    const ttlHours = Number(
      this.configService.get<string>('ORG_INVITATION_TTL_HOURS') || '72',
    );
    const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
    const rawToken = this.generateRawToken();
    const invitationUrl = this.buildInvitationUrl(rawToken);

    const matchedUser = await this.userRepo.findOne({
      where: { email: normalizedEmail },
    });

    const saved = await this.dataSource.transaction(async (manager) => {
      const inviteRepo = manager.getRepository(OrganizationInvitation);
      existing.status = OrganizationInvitationStatus.REVOKED;
      existing.revokedAt = new Date();
      await inviteRepo.save(existing);

      const replacement = inviteRepo.create({
        organizationId: organization.id,
        invitedEmail: normalizedEmail,
        role: existing.role,
        status: OrganizationInvitationStatus.PENDING,
        tokenHash: this.hashToken(rawToken),
        invitedByUserId: userId,
        expiresAt,
        acceptedAt: null,
        declinedAt: null,
        revokedAt: null,
        acceptedByUserId: null,
      });
      return inviteRepo.save(replacement);
    });

    await this.sendInvitationEmail({
      toEmail: normalizedEmail,
      organizationName: organization.legalName,
      role: existing.role,
      invitationUrl,
      expiresAt,
      recipientUserId: matchedUser?.id ?? null,
    });

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'INVITATION_RESENT',
      entityType: 'OrganizationInvitation',
      entityId: saved.id,
      metadata: {
        previousInvitationId: existing.id,
        invitedEmail: saved.invitedEmail,
        role: saved.role,
        expiresAt: expiresAt.toISOString(),
      },
    });

    return {
      id: saved.id,
      invitedEmail: saved.invitedEmail,
      role: saved.role,
      status: saved.status,
      expiresAt: saved.expiresAt,
    };
  }

  async revokeInvitation(
    userId: string,
    invitationId: string,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    const existing = await this.invitationRepo.findOne({
      where: { id: invitationId, organizationId: organization.id },
    });
    if (!existing) {
      throw new NotFoundException('Invitation not found in this organization.');
    }
    if (existing.status !== OrganizationInvitationStatus.PENDING) {
      throw new BadRequestException(
        `Only PENDING invitations can be revoked (current: ${existing.status}).`,
      );
    }

    const normalizedEmail = this.normalizeEmail(existing.invitedEmail);

    await this.dataSource.transaction(async (manager) => {
      const inviteRepo = manager.getRepository(OrganizationInvitation);
      const memberRepo = manager.getRepository(OrganizationMember);

      existing.status = OrganizationInvitationStatus.REVOKED;
      existing.revokedAt = new Date();
      await inviteRepo.save(existing);

      const member = await memberRepo.findOne({
        where: {
          organizationId: organization.id,
          invitedEmail: normalizedEmail,
          status: OrganizationMemberStatus.INVITED,
        },
      });
      if (member) {
        member.status = OrganizationMemberStatus.REVOKED;
        await memberRepo.save(member);
      }
    });

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'INVITATION_REVOKED',
      entityType: 'OrganizationInvitation',
      entityId: existing.id,
      metadata: { invitedEmail: existing.invitedEmail },
    });

    return { id: existing.id, status: existing.status };
  }

  async updateMemberRole(
    userId: string,
    memberId: string,
    dto: UpdateMemberRoleDto,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    const target = await this.memberRepo.findOne({
      where: { id: memberId, organizationId: organization.id },
    });

    if (!target) {
      throw new NotFoundException('Organization member not found.');
    }

    if (
      target.role === OrganizationRole.ORG_ADMIN &&
      target.status === OrganizationMemberStatus.ACTIVE &&
      dto.role !== OrganizationRole.ORG_ADMIN
    ) {
      const activeAdmins = await this.memberRepo.count({
        where: {
          organizationId: organization.id,
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
        },
      });
      if (activeAdmins <= 1) {
        throw new BadRequestException(
          'Organization must retain at least one active ORG_ADMIN.',
        );
      }

      await this.assertCanModifyAdminTarget(userId, target);
    }

    const previousRole = target.role;
    target.role = dto.role;
    const saved = await this.memberRepo.save(target);

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'MEMBER_ROLE_UPDATED',
      entityType: 'OrganizationMember',
      entityId: saved.id,
      metadata: {
        targetEmail: saved.invitedEmail,
        previousRole,
        newRole: saved.role,
      },
    });

    return { member: saved };
  }

  async updateMemberStatus(
    userId: string,
    memberId: string,
    dto: UpdateMemberStatusDto,
    requestedOrgId?: string,
  ) {
    const { organization, membership } = await this.requireMembershipWithRoles(
      userId,
      [OrganizationRole.ORG_ADMIN],
      requestedOrgId,
    );

    const target = await this.memberRepo.findOne({
      where: { id: memberId, organizationId: organization.id },
    });

    if (!target) {
      throw new NotFoundException('Organization member not found.');
    }

    if (
      target.status === OrganizationMemberStatus.INVITED &&
      dto.status === OrganizationMemberStatus.ACTIVE
    ) {
      throw new BadRequestException(
        'Invited members cannot be activated manually; they must accept their invitation link.',
      );
    }

    if (
      target.role === OrganizationRole.ORG_ADMIN &&
      target.status === OrganizationMemberStatus.ACTIVE &&
      dto.status !== OrganizationMemberStatus.ACTIVE
    ) {
      const activeAdmins = await this.memberRepo.count({
        where: {
          organizationId: organization.id,
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
        },
      });
      if (activeAdmins <= 1) {
        throw new BadRequestException(
          'Cannot suspend or revoke the last active ORG_ADMIN.',
        );
      }

      await this.assertCanModifyAdminTarget(userId, target);
    }

    const previousStatus = target.status;

    const { saved, accountDeactivated } = await this.dataSource.transaction(
      async (manager) => {
        const memberRepo = manager.getRepository(OrganizationMember);
        const inviteRepo = manager.getRepository(OrganizationInvitation);

        target.status = dto.status;
        const updatedMember = await memberRepo.save(target);

        let deactivated = false;

        if (dto.status === OrganizationMemberStatus.REVOKED) {
          if (target.invitedEmail) {
            const pendingInvites = await inviteRepo.find({
              where: {
                organizationId: organization.id,
                invitedEmail: this.normalizeEmail(target.invitedEmail),
                status: OrganizationInvitationStatus.PENDING,
              },
            });
            if (pendingInvites.length > 0) {
              const now = new Date();
              for (const inv of pendingInvites) {
                inv.status = OrganizationInvitationStatus.REVOKED;
                inv.revokedAt = now;
              }
              await inviteRepo.save(pendingInvites);
            }
          }

          deactivated = await this.deactivateOrphanedStaffUser(
            manager,
            target.userId,
          );
        }

        return { saved: updatedMember, accountDeactivated: deactivated };
      },
    );

    const action =
      dto.status === OrganizationMemberStatus.SUSPENDED
        ? 'MEMBER_SUSPENDED'
        : dto.status === OrganizationMemberStatus.REVOKED
          ? 'MEMBER_REVOKED'
          : previousStatus === OrganizationMemberStatus.SUSPENDED &&
              dto.status === OrganizationMemberStatus.ACTIVE
            ? 'MEMBER_REINSTATED'
            : 'MEMBER_STATUS_UPDATED';

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action,
      entityType: 'OrganizationMember',
      entityId: saved.id,
      metadata: {
        targetEmail: saved.invitedEmail,
        previousStatus,
        newStatus: saved.status,
        accountDeactivated,
      },
    });

    return { member: saved, accountDeactivated };
  }

  async getAuditLogs(userId: string, requestedOrgId?: string, limit = 100) {
    const { organization } = await this.requireMembershipWithRoles(
      userId,
      [
        OrganizationRole.ORG_ADMIN,
        OrganizationRole.COMPLIANCE,
        OrganizationRole.FINANCE,
      ],
      requestedOrgId,
    );
    return this.auditService.listByOrganization(organization.id, limit);
  }

  async leaveOrganization(userId: string, requestedOrgId?: string) {
    const active = await this.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );
    if (!active) {
      throw new NotFoundException(
        'No active organization membership found to leave.',
      );
    }

    const { organization, membership } = active;

    if (membership.role === OrganizationRole.ORG_ADMIN) {
      const otherActiveAdmins = await this.memberRepo.count({
        where: {
          organizationId: organization.id,
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
        },
      });
      if (otherActiveAdmins <= 1) {
        throw new BadRequestException(
          'You are the last active ORG_ADMIN of this organization. Assign another ORG_ADMIN before leaving.',
        );
      }
    }

    const { saved, accountDeactivated } = await this.dataSource.transaction(
      async (manager) => {
        const memberRepo = manager.getRepository(OrganizationMember);
        membership.status = OrganizationMemberStatus.REVOKED;
        const updatedMember = await memberRepo.save(membership);

        const deactivated = await this.deactivateOrphanedStaffUser(
          manager,
          userId,
        );

        return { saved: updatedMember, accountDeactivated: deactivated };
      },
    );

    if (this.selectedOrgByUser.get(userId) === organization.id) {
      this.selectedOrgByUser.delete(userId);
    }

    const remainingActive = accountDeactivated
      ? null
      : await this.getActiveMembershipForUser(userId);
    if (remainingActive) {
      this.selectedOrgByUser.set(userId, remainingActive.organization.id);
    }

    await this.auditService.record({
      organizationId: organization.id,
      actorUserId: userId,
      actorOrgRole: membership.role,
      action: 'MEMBER_LEFT_ORGANIZATION',
      entityType: 'OrganizationMember',
      entityId: saved.id,
      metadata: {
        leftRole: membership.role,
        nextOrganizationId: remainingActive?.organization.id ?? null,
        accountDeactivated,
      },
    });

    return {
      leftOrganizationId: organization.id,
      status: saved.status,
      accountDeactivated,
      nextOrganizationId: remainingActive?.organization.id ?? null,
      nextRole: remainingActive?.membership.role ?? null,
    };
  }
}
