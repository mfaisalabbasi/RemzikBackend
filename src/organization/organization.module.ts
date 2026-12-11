import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization } from './entities/organization.entity';
import { OrganizationMember } from './entities/organization-member.entity';
import { OrganizationAuditLog } from './entities/audit-log.entity';
import { OrganizationInvitation } from './entities/organization-invitation.entity';
import { OrganizationService } from './organization.service';
import { OrganizationAuditService } from './audit.service';
import { OrganizationController } from './organization.controller';
import { OrgRolesGuard } from './guards/org-roles.guard';
import { User } from 'src/user/user.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { NotificationsModule } from 'src/notifications/notifications.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Organization,
      OrganizationMember,
      OrganizationAuditLog,
      OrganizationInvitation,
      User,
      PartnerProfile,
      KycProfile,
    ]),
    NotificationsModule,
  ],
  controllers: [OrganizationController],
  providers: [OrganizationService, OrganizationAuditService, OrgRolesGuard],
  exports: [
    OrganizationService,
    OrganizationAuditService,
    OrgRolesGuard,
    TypeOrmModule,
  ],
})
export class OrganizationModule {}
