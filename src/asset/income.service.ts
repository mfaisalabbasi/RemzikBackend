import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateIncomeDto } from './dto/create-income.dto';
import { AssetIncome } from './asset-income.entity';
import { Asset } from './asset.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

const INCOME_WRITER_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.FINANCE,
];

@Injectable()
export class IncomeService {
  constructor(
    @InjectRepository(AssetIncome)
    private readonly incomeRepo: Repository<AssetIncome>,
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  async createReport(
    partnerUserId: string,
    dto: CreateIncomeDto,
    requestedOrgId?: string,
  ) {
    const netAmount = Number((dto.grossAmount - dto.expenses).toFixed(2));

    if (netAmount <= 0) {
      throw new BadRequestException(
        'Expenses cannot be higher than Gross Income. No profit to distribute.',
      );
    }

    const asset = await this.assetRepo.findOne({
      where: { id: dto.assetId },
      relations: ['partner'],
    });
    if (!asset) {
      throw new NotFoundException('Underlying asset not found');
    }

    const activeOrg = await this.orgService.getActiveMembershipForUser(
      partnerUserId,
      requestedOrgId || asset.organizationId || undefined,
    );
    const directPartner = await this.partnerRepo.findOne({
      where: { user: { id: partnerUserId } },
    });

    if (activeOrg) {
      if (!INCOME_WRITER_ROLES.includes(activeOrg.membership.role)) {
        throw new ForbiddenException(
          `Role ${activeOrg.membership.role} cannot record income reports. Required: ORG_ADMIN or FINANCE.`,
        );
      }

      const matchesOrg = asset.organizationId === activeOrg.organization.id;
      const matchesLegacyPartner =
        activeOrg.organization.legacyPartnerId &&
        asset.partner?.id === activeOrg.organization.legacyPartnerId;

      if (!matchesOrg && !matchesLegacyPartner) {
        throw new ForbiddenException(
          'Asset does not belong to your active organization.',
        );
      }
    } else if (directPartner) {
      if (asset.partner?.id !== directPartner.id) {
        throw new ForbiddenException(
          'Asset does not belong to your partner profile.',
        );
      }
    }

    const income = this.incomeRepo.create({
      asset: { id: dto.assetId },
      grossAmount: dto.grossAmount,
      expenses: dto.expenses,
      period: dto.period,
      documentUrl: dto.documentUrl,
      netAmount,
      isDistributed: false,
    });

    const saved = await this.incomeRepo.save(income);

    const orgId = activeOrg?.organization.id ?? asset.organizationId ?? null;
    if (orgId) {
      await this.auditService.record({
        organizationId: orgId,
        actorUserId: partnerUserId,
        actorOrgRole: activeOrg?.membership.role ?? null,
        action: 'ASSET_INCOME_REPORT_CREATED',
        entityType: 'AssetIncome',
        entityId: saved.id,
        metadata: {
          assetId: dto.assetId,
          period: dto.period,
          grossAmount: dto.grossAmount,
          expenses: dto.expenses,
          netAmount,
        },
      });
    }

    return saved;
  }

  async getAssetHistory(
    assetId: string,
    userId?: string,
    requestedOrgId?: string,
  ) {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });
    if (!asset) {
      throw new NotFoundException('Underlying asset not found');
    }

    if (userId) {
      const activeOrg = await this.orgService.getActiveMembershipForUser(
        userId,
        requestedOrgId || asset.organizationId || undefined,
      );
      const isOwner = asset.partner?.user?.id === userId;
      const matchesOrg =
        activeOrg && asset.organizationId === activeOrg.organization.id;

      if (!isOwner && !matchesOrg) {
        throw new ForbiddenException(
          'You do not have access to income history for this asset.',
        );
      }
    }

    return await this.incomeRepo.find({
      where: { asset: { id: assetId } },
      order: { createdAt: 'DESC' },
      relations: ['asset'],
    });
  }
}
