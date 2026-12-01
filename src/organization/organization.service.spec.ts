import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import * as nodemailer from 'nodemailer';

jest.mock('nodemailer', () => ({
  createTransport: jest.fn(),
}));

jest.mock('src/notifications/notifications.orchestrator', () => ({
  NotificationOrchestrator: class NotificationOrchestrator {},
}));

jest.mock('./entities/organization.entity', () => ({
  Organization: class Organization {},
}));

jest.mock('./entities/organization-member.entity', () => ({
  OrganizationMember: class OrganizationMember {},
}));

jest.mock('./entities/organization-invitation.entity', () => ({
  OrganizationInvitation: class OrganizationInvitation {},
}));

jest.mock('./enums/organization-invitation.enum', () => ({
  OrganizationInvitationStatus: {
    PENDING: 'PENDING',
    ACCEPTED: 'ACCEPTED',
    DECLINED: 'DECLINED',
    REVOKED: 'REVOKED',
    EXPIRED: 'EXPIRED',
  },
}));

jest.mock('./enums/organization.enums', () => ({
  OrganizationMemberStatus: {
    ACTIVE: 'ACTIVE',
    INVITED: 'INVITED',
    SUSPENDED: 'SUSPENDED',
    REVOKED: 'REVOKED',
  },
  OrganizationRole: {
    ORG_ADMIN: 'ORG_ADMIN',
    ORIGINATOR: 'ORIGINATOR',
    COMPLIANCE: 'COMPLIANCE',
    FINANCE: 'FINANCE',
    VIEWER: 'VIEWER',
  },
}));

jest.mock('./audit.service', () => ({
  OrganizationAuditService: class OrganizationAuditService {},
}));

jest.mock('src/user/user.entity', () => ({
  User: class User {},
}));

import { OrganizationService } from './organization.service';
import { OrganizationInvitationStatus } from './enums/organization-invitation.enum';
import {
  OrganizationMemberStatus,
  OrganizationRole,
} from './enums/organization.enums';

describe('OrganizationService', () => {
  let service: OrganizationService;
  let mockOrgRepo: any;
  let mockMemberRepo: any;
  let mockInvitationRepo: any;
  let mockUserRepo: any;
  let mockDataSource: any;
  let mockAuditService: any;
  let mockConfigService: any;
  let mockNotificationOrchestrator: any;
  let mockSendMail: jest.Mock;
  let mockTxOrgRepo: any;
  let mockTxMemberRepo: any;
  let mockTxInvitationRepo: any;
  let mockTxUserRepo: any;

  const sha256 = (raw: string) =>
    crypto.createHash('sha256').update(raw).digest('hex');

  beforeEach(() => {
    jest.clearAllMocks();

    mockSendMail = jest.fn().mockResolvedValue({ messageId: 'msg-1' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: mockSendMail,
    });

    mockOrgRepo = {
      findOne: jest.fn(),
      save: jest.fn(async (o) => ({ id: 'org-1', ...o })),
      create: jest.fn((d) => ({ ...d })),
    };

    mockMemberRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn(async (m) => ({ id: m.id || 'mem-1', ...m })),
      create: jest.fn((d) => ({ id: 'mem-new', ...d })),
      count: jest.fn().mockResolvedValue(1),
    };

    mockInvitationRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      save: jest.fn(async (i) => ({ id: i.id || 'inv-1', ...i })),
      create: jest.fn((d) => ({ id: 'inv-new', ...d })),
    };

    mockUserRepo = {
      findOne: jest.fn(),
    };

    mockTxOrgRepo = {
      create: jest.fn((d) => ({ id: 'org-created', ...d })),
      save: jest.fn(async (o) => ({ id: o.id || 'org-created', ...o })),
    };

    mockTxMemberRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((d) => ({ id: 'mem-owner', ...d })),
      save: jest.fn(async (m) => ({ id: m.id || 'mem-owner', ...m })),
    };

    mockTxInvitationRepo = {
      findOne: jest.fn(),
      create: jest.fn((d) => ({ id: 'inv-created', ...d })),
      save: jest.fn(async (i) => ({ id: i.id || 'inv-created', ...i })),
    };

    mockTxUserRepo = {
      findOne: jest.fn(),
    };

    mockDataSource = {
      transaction: jest.fn(async (cb: any) =>
        cb({
          getRepository: jest.fn((entity: any) => {
            const name = entity?.name;
            if (name === 'Organization') return mockTxOrgRepo;
            if (name === 'OrganizationMember') return mockTxMemberRepo;
            if (name === 'OrganizationInvitation') return mockTxInvitationRepo;
            if (name === 'User') return mockTxUserRepo;
            return mockMemberRepo;
          }),
        }),
      ),
    };

    mockAuditService = {
      record: jest.fn().mockResolvedValue(undefined),
    };

    const configMap: Record<string, string> = {
      FRONTEND_URL: 'https://app.remzik.io',
      SMTP_USER: 'noreply@remzik.io',
      SMTP_PASS: 'app-password',
      SMTP_HOST: 'smtp.remzik.io',
      SMTP_PORT: '465',
      ORG_INVITATION_TTL_HOURS: '72',
    };

    mockConfigService = {
      get: jest.fn((key: string) => configMap[key]),
    };

    mockNotificationOrchestrator = {
      buildAndSave: jest.fn().mockResolvedValue(undefined),
    };

    service = new OrganizationService(
      mockOrgRepo,
      mockMemberRepo,
      mockInvitationRepo,
      mockUserRepo,
      mockDataSource,
      mockAuditService,
      mockConfigService,
      mockNotificationOrchestrator,
    );
  });

  describe('createOrganization & selectOrganizationContext', () => {
    it('prevents creating a second active ORG_ADMIN organization', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        email: 'faisal@remzik.io',
      });
      mockMemberRepo.findOne.mockResolvedValueOnce({
        id: 'existing-admin-mem',
        role: OrganizationRole.ORG_ADMIN,
        status: OrganizationMemberStatus.ACTIVE,
      });

      await expect(
        service.createOrganization('u-1', { legalName: 'Second Org' } as any),
      ).rejects.toThrow(ConflictException);
    });

    it('creates organization, provisions owner as ORG_ADMIN, records audit, and sets active context', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'u-1',
        email: 'Faisal@Remzik.io',
      });
      mockMemberRepo.findOne.mockResolvedValueOnce(null);

      const created = await service.createOrganization('u-1', {
        legalName: 'Peshawari Holdings',
        jurisdiction: 'sa',
        defaultCurrency: 'sar',
      } as any);

      expect(created.currentRole).toBe(OrganizationRole.ORG_ADMIN);
      expect(mockTxOrgRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          legalName: 'Peshawari Holdings',
          jurisdiction: 'SA',
          defaultCurrency: 'SAR',
        }),
      );
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ORGANIZATION_CREATED',
          actorUserId: 'u-1',
        }),
      );

      mockMemberRepo.findOne.mockResolvedValueOnce({
        id: 'mem-org-2',
        userId: 'u-1',
        organizationId: 'org-2',
        role: OrganizationRole.FINANCE,
        status: OrganizationMemberStatus.ACTIVE,
        organization: { id: 'org-2', legalName: 'Al Hamdaniyah Ventures' },
      });

      const selected = await service.selectOrganizationContext('u-1', 'org-2');
      expect(selected.activeOrganizationId).toBe('org-2');
      expect(selected.currentRole).toBe(OrganizationRole.FINANCE);
    });

    it('rejects selecting an organization without an active membership', async () => {
      mockMemberRepo.findOne.mockResolvedValueOnce(null);

      await expect(
        service.selectOrganizationContext('u-1', 'org-forbidden'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('inviteMember, previewInvitation, acceptInvitation, and declineInvitation', () => {
    it('dispatches email and notification, creates invitation & INVITED member, and logs audit', async () => {
      mockMemberRepo.find.mockResolvedValueOnce([
        {
          id: 'mem-admin',
          userId: 'admin-1',
          organizationId: 'org-1',
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
          organization: { id: 'org-1', legalName: 'Remzik Riyadh' },
        },
      ]);
      mockMemberRepo.findOne.mockResolvedValueOnce(null);
      mockInvitationRepo.findOne.mockResolvedValueOnce(null);
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'existing-user-9',
        email: 'finance@remzik.io',
      });

      const res = await service.inviteMember(
        'admin-1',
        {
          email: 'Finance@Remzik.io ',
          role: OrganizationRole.FINANCE,
        } as any,
        'org-1',
      );

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'finance@remzik.io',
          subject: expect.stringContaining('Remzik Riyadh'),
        }),
      );
      expect(mockNotificationOrchestrator.buildAndSave).toHaveBeenCalledWith(
        'existing-user-9',
        'organization.invitation_received',
        expect.objectContaining({ title: 'Invitation to Remzik Riyadh' }),
      );
      expect(res.invitation.invitedEmail).toBe('finance@remzik.io');
      expect(res.invitation.role).toBe(OrganizationRole.FINANCE);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'MEMBER_INVITED' }),
      );
    });

    it('previews invitation validity and detects expired tokens', async () => {
      const rawToken = 'raw-token-abc';
      mockInvitationRepo.findOne.mockResolvedValueOnce({
        id: 'inv-1',
        organizationId: 'org-1',
        organization: { legalName: 'Remzik Riyadh', jurisdiction: 'SA' },
        invitedEmail: 'member@remzik.io',
        role: OrganizationRole.VIEWER,
        status: OrganizationInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() - 60_000),
      });

      const preview = await service.previewInvitation(rawToken);
      expect(mockInvitationRepo.findOne).toHaveBeenCalledWith({
        where: { tokenHash: sha256(rawToken) },
        relations: ['organization'],
      });
      expect(preview.isValid).toBe(false);
      expect(preview.status).toBe(OrganizationInvitationStatus.EXPIRED);
    });

    it('accepts a valid invitation for matching user email and activates membership', async () => {
      const rawToken = 'valid-invite-token';
      mockTxInvitationRepo.findOne.mockResolvedValueOnce({
        id: 'inv-1',
        organizationId: 'org-1',
        organization: { legalName: 'Remzik Riyadh' },
        invitedEmail: 'invitee@remzik.io',
        role: OrganizationRole.COMPLIANCE,
        status: OrganizationInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 3_600_000),
        invitedByUserId: 'admin-1',
      });
      mockTxUserRepo.findOne.mockResolvedValueOnce({
        id: 'user-55',
        email: 'invitee@remzik.io',
      });
      mockTxMemberRepo.findOne.mockResolvedValueOnce(null);

      const accepted = await service.acceptInvitation(rawToken, 'user-55');

      expect(accepted).toEqual(
        expect.objectContaining({
          organizationId: 'org-1',
          organizationName: 'Remzik Riyadh',
          role: OrganizationRole.COMPLIANCE,
          status: OrganizationMemberStatus.ACTIVE,
        }),
      );
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'INVITATION_ACCEPTED' }),
      );
    });

    it('rejects accepting an invitation when signed-in user email does not match', async () => {
      mockTxInvitationRepo.findOne.mockResolvedValueOnce({
        id: 'inv-1',
        organizationId: 'org-1',
        invitedEmail: 'target@remzik.io',
        role: OrganizationRole.VIEWER,
        status: OrganizationInvitationStatus.PENDING,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      mockTxUserRepo.findOne.mockResolvedValueOnce({
        id: 'user-99',
        email: 'other@remzik.io',
      });

      await expect(
        service.acceptInvitation('tok-123', 'user-99'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('updateMemberRole & revokeInvitation', () => {
    it('prevents demoting the last active ORG_ADMIN', async () => {
      mockMemberRepo.find.mockResolvedValueOnce([
        {
          id: 'mem-admin',
          userId: 'admin-1',
          organizationId: 'org-1',
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
          organization: { id: 'org-1', legalName: 'Remzik Riyadh' },
        },
      ]);
      mockMemberRepo.findOne.mockResolvedValueOnce({
        id: 'mem-admin',
        userId: 'admin-1',
        organizationId: 'org-1',
        invitedEmail: 'admin@remzik.io',
        role: OrganizationRole.ORG_ADMIN,
        status: OrganizationMemberStatus.ACTIVE,
      });
      mockMemberRepo.count.mockResolvedValueOnce(1);

      await expect(
        service.updateMemberRole(
          'admin-1',
          'mem-admin',
          { role: OrganizationRole.VIEWER } as any,
          'org-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('revokes a PENDING invitation and updates INVITED member status to REVOKED', async () => {
      mockMemberRepo.find.mockResolvedValueOnce([
        {
          id: 'mem-admin',
          userId: 'admin-1',
          organizationId: 'org-1',
          role: OrganizationRole.ORG_ADMIN,
          status: OrganizationMemberStatus.ACTIVE,
          organization: { id: 'org-1', legalName: 'Remzik Riyadh' },
        },
      ]);
      const pendingInvite: any = {
        id: 'inv-10',
        organizationId: 'org-1',
        invitedEmail: 'revokee@remzik.io',
        status: OrganizationInvitationStatus.PENDING,
      };
      const invitedMember: any = {
        id: 'mem-inv',
        organizationId: 'org-1',
        invitedEmail: 'revokee@remzik.io',
        status: OrganizationMemberStatus.INVITED,
      };

      mockInvitationRepo.findOne.mockResolvedValueOnce(pendingInvite);
      mockMemberRepo.findOne.mockResolvedValueOnce(invitedMember);

      const res = await service.revokeInvitation('admin-1', 'inv-10', 'org-1');

      expect(res).toEqual({
        id: 'inv-10',
        status: OrganizationInvitationStatus.REVOKED,
      });
      expect(invitedMember.status).toBe(OrganizationMemberStatus.REVOKED);
      expect(mockMemberRepo.save).toHaveBeenCalledWith(invitedMember);
      expect(mockAuditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'INVITATION_REVOKED' }),
      );
    });
  });
});
