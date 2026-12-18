import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, FindOptionsWhere, IsNull, Repository } from 'typeorm';
import { Asset } from './asset.entity';
import { InvestmentProduct } from './investment-product.entity';
import { CreateAssetDto } from './dto/create-asset.dto';
import { PartnerProfile } from 'src/partner/partner.entity';
import { AssetStatus } from './enums/asset-status.enum';
import { StorageService } from '../storage/storage.service';
import { Investment } from 'src/investment/investment.entity';
import { InvestmentStatus } from 'src/investment/enums/investment-status.enum';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

interface PartnerOrOrgScope {
  partner: PartnerProfile | null;
  organizationId: string | null;
  orgRole: OrganizationRole | null;
  userId: string;
}

interface UploadFilesInput {
  galleryImages?: Express.Multer.File[];
  legalDocuments?: Express.Multer.File[];
  financialDocuments?: Express.Multer.File[];
  otherDocuments?: Express.Multer.File[];
}

const ASSET_WRITER_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.ORIGINATOR,
];

@Injectable()
export class AssetService {
  private readonly logger = new Logger(AssetService.name);

  constructor(
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(InvestmentProduct)
    private readonly productRepo: Repository<InvestmentProduct>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    private readonly storageService: StorageService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private isValidUuid(id: string): boolean {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return uuidRegex.test(id);
  }

  private getAssetExpectedYield(asset: Asset): number {
    const products = asset.products || [];
    if (products.length === 0) return 0;
    const sum = products.reduce(
      (acc, p) => acc + Number(p.expectedYield || 0),
      0,
    );
    return Number((sum / products.length).toFixed(2));
  }

  private async uploadFiles(
    fileList: Express.Multer.File[] | undefined,
    folder: string,
  ): Promise<string[]> {
    const urls: string[] = [];
    if (!fileList?.length) return urls;
    for (const file of fileList) {
      const url = await this.storageService.uploadFile(file, folder);
      urls.push(url);
    }
    return urls;
  }

  private mapAssetStatusToDoc(status: AssetStatus): string {
    switch (status) {
      case AssetStatus.APPROVED:
        return 'Approved';
      case AssetStatus.SUBMITTED:
        return 'Submitted';
      case AssetStatus.REJECTED:
        return 'Rejected';
      default:
        return 'Pending';
    }
  }

  private async resolveScope(
    userId: string,
    requestedOrgId?: string,
  ): Promise<PartnerOrOrgScope | null> {
    const directPartner = await this.partnerRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    const activeOrg = await this.orgService.getActiveMembershipForUser(
      userId,
      requestedOrgId,
    );
    if (activeOrg) {
      let linkedPartner = directPartner;
      if (!linkedPartner && activeOrg.organization.legacyPartnerId) {
        linkedPartner = await this.partnerRepo.findOne({
          where: { id: activeOrg.organization.legacyPartnerId },
          relations: ['user'],
        });
      }

      return {
        partner: linkedPartner,
        organizationId: activeOrg.organization.id,
        orgRole: activeOrg.membership.role,
        userId,
      };
    }

    if (!directPartner) {
      return null;
    }

    return {
      partner: directPartner,
      organizationId: null,
      orgRole: null,
      userId,
    };
  }

  private async resolveActorOrgRole(
    actorUserId?: string,
    orgId?: string | null,
  ): Promise<OrganizationRole | null> {
    if (!actorUserId || !orgId) return null;
    const membership = await this.orgService.getActiveMembershipForUser(
      actorUserId,
      orgId,
    );
    return membership?.membership.role ?? null;
  }

  private async findScopedAssets(
    scope: PartnerOrOrgScope,
    options?: {
      relations?: string[];
      order?: Record<string, 'ASC' | 'DESC'>;
      status?: AssetStatus;
    },
  ): Promise<Asset[]> {
    const baseFilter: FindOptionsWhere<Asset> = {};
    if (options?.status) {
      baseFilter.status = options.status;
    }

    if (scope.organizationId) {
      const whereClauses: FindOptionsWhere<Asset>[] = [
        { ...baseFilter, organizationId: scope.organizationId },
      ];
      if (scope.partner?.id) {
        whereClauses.push({
          ...baseFilter,
          partner: { id: scope.partner.id },
          organizationId: IsNull(),
        });
      }
      return this.assetRepo.find({
        where: whereClauses,
        relations: options?.relations,
        order: options?.order,
      });
    }

    if (!scope.partner?.id) return [];

    return this.assetRepo.find({
      where: { ...baseFilter, partner: { id: scope.partner.id } },
      relations: options?.relations,
      order: options?.order,
    });
  }

  private applyScopeToInvestmentQuery(
    qb: ReturnType<Repository<Investment>['createQueryBuilder']>,
    scope: PartnerOrOrgScope,
  ) {
    if (scope.organizationId) {
      qb.andWhere(
        new Brackets((sub) => {
          sub.where('asset.organizationId = :orgId', {
            orgId: scope.organizationId,
          });
          if (scope.partner?.id) {
            sub.orWhere(
              'asset.partnerId = :partnerId AND asset.organizationId IS NULL',
              { partnerId: scope.partner.id },
            );
          }
        }),
      );
    } else if (scope.partner?.id) {
      qb.andWhere('asset.partnerId = :partnerId', {
        partnerId: scope.partner.id,
      });
    }
    return qb;
  }

  async createAsset(
    userId: string,
    dto: CreateAssetDto,
    files: UploadFilesInput,
    requestedOrgId?: string,
  ): Promise<Asset> {
    const scope = await this.resolveScope(userId, requestedOrgId);

    if (!scope || !scope.organizationId) {
      throw new ForbiddenException(
        'An active organization is required before submitting assets. Please create or join an organization first.',
      );
    }

    if (!scope.orgRole || !ASSET_WRITER_ROLES.includes(scope.orgRole)) {
      throw new ForbiddenException(
        `Role ${scope.orgRole || 'MEMBER'} is not permitted to submit physical assets. Required: ORG_ADMIN or ORIGINATOR.`,
      );
    }

    if (
      scope.partner?.user?.isActive === false ||
      scope.partner?.status === 'FROZEN'
    ) {
      throw new BadRequestException(
        'Action blocked: Your account or partner profile is currently inactive or frozen.',
      );
    }

    const totalValue = Number(dto.totalValue);
    if (!Number.isFinite(totalValue) || totalValue <= 0) {
      throw new BadRequestException(
        'Property valuation must be greater than 0',
      );
    }

    const rentalIncome =
      dto.rentalIncome !== undefined &&
      dto.rentalIncome !== null &&
      String(dto.rentalIncome).trim() !== ''
        ? Number(dto.rentalIncome)
        : null;

    if (
      rentalIncome !== null &&
      (!Number.isFinite(rentalIncome) || rentalIncome < 0)
    ) {
      throw new BadRequestException(
        'Annual gross income must be 0 or greater.',
      );
    }

    const assetSize =
      dto.assetSize !== undefined &&
      dto.assetSize !== null &&
      String(dto.assetSize).trim() !== ''
        ? Number(dto.assetSize)
        : null;

    if (assetSize !== null && (!Number.isFinite(assetSize) || assetSize < 0)) {
      throw new BadRequestException('Gross area must be 0 or greater.');
    }

    let uploadedUrls: string[] = [];
    try {
      const [
        galleryImages,
        legalDocuments,
        financialDocuments,
        otherDocuments,
      ] = await Promise.all([
        this.uploadFiles(files?.galleryImages, 'assets/gallery'),
        this.uploadFiles(files?.legalDocuments, 'assets/legal'),
        this.uploadFiles(files?.financialDocuments, 'assets/financial'),
        this.uploadFiles(files?.otherDocuments, 'assets/other'),
      ]);

      uploadedUrls = [
        ...galleryImages,
        ...legalDocuments,
        ...financialDocuments,
        ...otherDocuments,
      ];

      const asset: Asset = this.assetRepo.create({
        ...(scope.partner ? { partner: scope.partner } : {}),
        organizationId: scope.organizationId,
        type: dto.type,
        title: dto.title.trim(),
        description: dto.description.trim(),
        totalValue,
        location: dto.location?.trim() || null,
        rentalIncome,
        assetSize,
        galleryImages,
        legalDocuments,
        financialDocuments,
        otherDocuments,
        status: AssetStatus.SUBMITTED,
      });

      const savedAsset = await this.assetRepo.save(asset);

      await this.auditService.record({
        organizationId: scope.organizationId,
        actorUserId: userId,
        actorOrgRole: scope.orgRole,
        action: 'ASSET_SUBMITTED',
        entityType: 'Asset',
        entityId: savedAsset.id,
        metadata: {
          title: savedAsset.title,
          type: savedAsset.type,
          totalValue: savedAsset.totalValue,
        },
      });

      this.logger.log(
        `Physical Asset ${savedAsset.id} created successfully for organization ${scope.organizationId} by user ${userId} (${scope.orgRole})`,
      );
      return savedAsset;
    } catch (err: unknown) {
      if (uploadedUrls.length > 0 && this.storageService?.deleteFile) {
        await Promise.allSettled(
          uploadedUrls.map((url) => this.storageService.deleteFile(url)),
        );
      }

      if (
        err instanceof ForbiddenException ||
        err instanceof BadRequestException
      ) {
        throw err;
      }

      this.logger.error(
        `Asset creation failed: ${this.formatError(err)}. Cleaned up ${uploadedUrls.length} uploaded file(s).`,
      );
      throw new BadRequestException(
        'Asset creation failed. Please verify all fields and uploaded files.',
      );
    }
  }

  async getPartnerInvestors(
    userId: string,
    productId?: string,
    requestedOrgId?: string,
  ) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const qb = this.investmentRepo
      .createQueryBuilder('inv')
      .innerJoinAndSelect('inv.asset', 'asset')
      .leftJoinAndSelect('inv.product', 'product')
      .leftJoinAndSelect('inv.investor', 'investor')
      .leftJoinAndSelect('investor.user', 'investorUser')
      .orderBy('inv.createdAt', 'DESC');

    this.applyScopeToInvestmentQuery(qb, scope);

    if (productId) {
      qb.andWhere('inv.productId = :productId', { productId });
    }

    const investments = await qb.getMany();

    return investments.map((inv) => {
      const amount = Number(inv.amount || 0);
      const totalValue = Number(
        inv.product?.targetRaise ?? inv.asset?.totalValue ?? 0,
      );
      const ownershipPercent =
        totalValue > 0 ? ((amount / totalValue) * 100).toFixed(2) : '0';

      let lifecycleStatus = 'Joined';
      if (inv.status === InvestmentStatus.CONFIRMED) lifecycleStatus = 'Funded';
      if (
        inv.asset?.status === AssetStatus.FREEZ ||
        inv.asset?.status === AssetStatus.PAID
      ) {
        lifecycleStatus = 'Active';
      }

      const trancheName =
        inv.product?.productName || inv.product?.offeringStructure || null;

      return {
        id: inv.id,
        name: inv.investor?.user?.name || 'Investor',
        email: inv.investor?.user?.email || '',
        asset: inv.asset?.title || 'Tokenized RWA Asset',
        productId: inv.product?.id ?? null,
        trancheName,
        currency: 'SAR',
        invested: amount,
        ownership: `${ownershipPercent}%`,
        kycStatus: 'VERIFIED',
        status: lifecycleStatus,
      };
    });
  }

  async getPartnerWithdrawals(
    userId: string,
    productId?: string,
    requestedOrgId?: string,
  ) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const qb = this.investmentRepo
      .createQueryBuilder('inv')
      .innerJoinAndSelect('inv.asset', 'asset')
      .leftJoinAndSelect('inv.product', 'product')
      .leftJoinAndSelect('inv.investor', 'investor')
      .leftJoinAndSelect('investor.user', 'investorUser')
      .where('inv.status = :pending', { pending: InvestmentStatus.PENDING })
      .orderBy('inv.createdAt', 'DESC');

    this.applyScopeToInvestmentQuery(qb, scope);

    if (productId) {
      qb.andWhere('inv.productId = :productId', { productId });
    }

    const requests = await qb.getMany();

    return requests.map((reqItem) => {
      const trancheName =
        reqItem.product?.productName ||
        reqItem.product?.offeringStructure ||
        null;

      return {
        id: reqItem.id,
        asset: reqItem.asset?.title || 'RWA Asset',
        productId: reqItem.product?.id ?? null,
        trancheName,
        currency: 'SAR',
        amount: Number(reqItem.amount || 0),
        status: 'Pending',
        investorName: reqItem.investor?.user?.name || 'Investor',
      };
    });
  }

  async getAssetsByPartner(userId: string, requestedOrgId?: string) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      relations: ['products'],
      order: { createdAt: 'DESC' },
    });

    return Promise.all(
      assets.map(async (a) => {
        const stats = await this.investmentRepo
          .createQueryBuilder('inv')
          .select('SUM(CAST(inv.amount AS NUMERIC))', 'raised')
          .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
          .where('inv.assetId = :id', { id: a.id })
          .andWhere('inv.status != :pending', {
            pending: InvestmentStatus.PENDING,
          })
          .getRawOne<{ raised: string | null; investors: string | null }>();

        const raisedAmount = parseFloat(stats?.raised || '0') || 0;
        const targetAmount = Number(a.totalValue) || 0;

        let stage = 'Approved';
        if (a.status === AssetStatus.SUBMITTED) stage = 'Compliance';
        else if (a.status === AssetStatus.REJECTED) stage = 'Rejected';
        else if (
          raisedAmount >= targetAmount ||
          a.status === AssetStatus.FREEZ ||
          a.status === AssetStatus.PAID
        ) {
          stage = 'Completed';
        } else if (a.status === AssetStatus.APPROVED) {
          stage = 'Funding';
        }

        return {
          id: a.id,
          name: a.title,
          type: a.type || 'Real Estate',
          stage,
          target: targetAmount,
          raised: raisedAmount,
          roi: this.getAssetExpectedYield(a),
          investors: parseInt(stats?.investors || '0', 10) || 0,
        };
      }),
    );
  }

  async getRecentActivity(userId: string, requestedOrgId?: string) {
    try {
      const scope = await this.resolveScope(userId, requestedOrgId);
      if (!scope) return [];

      const assets = await this.findScopedAssets(scope);
      if (assets.length === 0) return [];

      const assetIds = assets.map((a) => a.id);
      const activities = await this.investmentRepo
        .createQueryBuilder('inv')
        .innerJoin('inv.asset', 'asset')
        .leftJoin('inv.product', 'product')
        .innerJoin('inv.investor', 'investor')
        .innerJoin('investor.user', 'user')
        .select([
          'inv.id AS "id"',
          'user.name AS "investorName"',
          'asset.title AS "assetName"',
          'product.id AS "productId"',
          'product.productName AS "productName"',
          'product.offeringStructure AS "offeringStructure"',
          'inv.amount AS "amount"',
          'inv.status AS "status"',
          'inv.createdAt AS "date"',
        ])
        .where('inv.assetId IN (:...assetIds)', { assetIds })
        .orderBy('inv.createdAt', 'DESC')
        .limit(7)
        .getRawMany<{
          id: string;
          investorName: string | null;
          assetName: string | null;
          productId: string | null;
          productName: string | null;
          offeringStructure: string | null;
          amount: string | number | null;
          status: string | null;
          date: Date | string | null;
        }>();

      return activities.map((act) => ({
        id: act.id,
        investorName: act.investorName || 'Investor',
        assetName: act.assetName || 'Asset',
        productId: act.productId || null,
        trancheName: act.productName || act.offeringStructure || null,
        amount: Number(act.amount) || 0,
        status: act.status || 'PENDING',
        date: act.date
          ? new Date(act.date).toLocaleDateString('en-GB', {
              day: 'numeric',
              month: 'short',
            })
          : 'Recent',
      }));
    } catch (error: unknown) {
      this.logger.error(`Activity Error: ${this.formatError(error)}`);
      return [];
    }
  }

  async getPartnerKPI(userId: string, requestedOrgId?: string) {
    try {
      const scope = await this.resolveScope(userId, requestedOrgId);
      if (!scope) throw new BadRequestException('Partner profile required');

      const assets = await this.findScopedAssets(scope, {
        relations: ['products'],
      });
      if (assets.length === 0) {
        return {
          totalAssets: 0,
          activeFunding: 0,
          fullyFunded: 0,
          pendingCompliance: 0,
          totalRaised: 0,
          avgROI: 0,
        };
      }

      const assetIds = assets.map((a) => a.id);
      const totalRaisedRes = await this.investmentRepo
        .createQueryBuilder('inv')
        .select('SUM(CAST(inv.amount AS NUMERIC))', 'sum')
        .where('inv.assetId IN (:...assetIds)', { assetIds })
        .andWhere('inv.status != :pending', {
          pending: InvestmentStatus.PENDING,
        })
        .getRawOne<{ sum: string | null }>();

      const assetStats = await Promise.all(
        assets.map(async (a) => {
          const res = await this.investmentRepo
            .createQueryBuilder('inv')
            .select('SUM(CAST(inv.amount AS NUMERIC))', 'sum')
            .where('inv.assetId = :id', { id: a.id })
            .andWhere('inv.status != :pending', {
              pending: InvestmentStatus.PENDING,
            })
            .getRawOne<{ sum: string | null }>();
          const raised = parseFloat(res?.sum || '0') || 0;
          const target = Number(a.totalValue) || 0;
          return {
            isFullyFunded:
              a.status === AssetStatus.FREEZ ||
              a.status === AssetStatus.PAID ||
              raised >= target,
            isActive: a.status === AssetStatus.APPROVED && raised < target,
          };
        }),
      );

      return {
        totalAssets: assets.length,
        activeFunding: assetStats.filter((s) => s.isActive).length,
        fullyFunded: assetStats.filter((s) => s.isFullyFunded).length,
        pendingCompliance: assets.filter(
          (a) => a.status === AssetStatus.SUBMITTED,
        ).length,
        totalRaised: parseFloat(totalRaisedRes?.sum || '0') || 0,
        avgROI: Number(
          (
            assets.reduce((s, a) => s + this.getAssetExpectedYield(a), 0) /
            assets.length
          ).toFixed(1),
        ),
      };
    } catch (error: unknown) {
      this.logger.error(`KPI Error: ${this.formatError(error)}`);
      return {
        totalAssets: 0,
        activeFunding: 0,
        fullyFunded: 0,
        pendingCompliance: 0,
        totalRaised: 0,
        avgROI: 0,
      };
    }
  }

  async getPartnerPerformance(userId: string, requestedOrgId?: string) {
    try {
      const scope = await this.resolveScope(userId, requestedOrgId);
      if (!scope) throw new BadRequestException('Partner profile not found');

      const assets = await this.findScopedAssets(scope, {
        relations: ['products'],
      });
      if (assets.length === 0) {
        return { totalFunding: 0, investors: 0, avgROI: '0.0', listings: 0 };
      }

      const assetIds = assets.map((a) => a.id);
      const stats = await this.investmentRepo
        .createQueryBuilder('inv')
        .select('SUM(CAST(inv.amount AS NUMERIC))', 'total')
        .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
        .where('inv.assetId IN (:...assetIds)', { assetIds })
        .andWhere('inv.status != :pending', {
          pending: InvestmentStatus.PENDING,
        })
        .getRawOne<{ total: string | null; investors: string | null }>();

      return {
        totalFunding: Math.floor(parseFloat(stats?.total || '0') || 0),
        investors: parseInt(stats?.investors || '0', 10) || 0,
        avgROI: (
          assets.reduce((sum, a) => sum + this.getAssetExpectedYield(a), 0) /
          assets.length
        ).toFixed(1),
        listings: assets.length,
      };
    } catch {
      return { totalFunding: 0, investors: 0, avgROI: '0.0', listings: 0 };
    }
  }

  async getPartnerLiveFunding(userId: string, requestedOrgId?: string) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      relations: ['products'],
      order: { createdAt: 'DESC' },
      status: AssetStatus.APPROVED,
    });

    const rows: Array<{
      id: string;
      assetId: string;
      productId: string | null;
      name: string;
      trancheName: string | null;
      target: number;
      raised: number;
      pendingAmount: number;
      stage: string;
    }> = [];

    for (const a of assets) {
      const products = Array.isArray(a.products) ? a.products : [];

      if (products.length > 0) {
        for (const p of products) {
          const [confirmedStats, pendingStats] = await Promise.all([
            this.investmentRepo
              .createQueryBuilder('inv')
              .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status = :confirmed', {
                confirmed: InvestmentStatus.CONFIRMED,
              })
              .getRawOne<{ raised: string | null }>(),
            this.investmentRepo
              .createQueryBuilder('inv')
              .select(
                'COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)',
                'pending',
              )
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status IN (:...pendingStatuses)', {
                pendingStatuses: [
                  InvestmentStatus.PENDING,
                  InvestmentStatus.PROCESSING,
                ],
              })
              .getRawOne<{ pending: string | null }>(),
          ]);

          rows.push({
            id: `${a.id}:${p.id}`,
            assetId: a.id,
            productId: p.id,
            name: a.title,
            trancheName: p.productName || p.offeringStructure || null,
            target: Number(p.targetRaise ?? a.totalValue) || 0,
            raised: parseFloat(confirmedStats?.raised || '0') || 0,
            pendingAmount: parseFloat(pendingStats?.pending || '0') || 0,
            stage: 'Funding',
          });
        }
      } else {
        const [confirmedStats, pendingStats] = await Promise.all([
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status = :confirmed', {
              confirmed: InvestmentStatus.CONFIRMED,
            })
            .getRawOne<{ raised: string | null }>(),
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'pending')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status IN (:...pendingStatuses)', {
              pendingStatuses: [
                InvestmentStatus.PENDING,
                InvestmentStatus.PROCESSING,
              ],
            })
            .getRawOne<{ pending: string | null }>(),
        ]);

        rows.push({
          id: a.id,
          assetId: a.id,
          productId: null,
          trancheName: null,
          name: a.title,
          target: Number(a.totalValue) || 0,
          raised: parseFloat(confirmedStats?.raised || '0') || 0,
          pendingAmount: parseFloat(pendingStats?.pending || '0') || 0,
          stage: 'Funding',
        });
      }
    }

    return rows;
  }

  async getPartnerFundingTable(userId: string, requestedOrgId?: string) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      relations: ['products'],
      order: { createdAt: 'DESC' },
    });

    const rows: Array<{
      id: string;
      assetId: string;
      productId: string | null;
      name: string;
      trancheName: string | null;
      target: number;
      raised: number;
      pendingAmount: number;
      investors: number;
      status: AssetStatus;
    }> = [];

    for (const a of assets) {
      const products = Array.isArray(a.products) ? a.products : [];

      if (products.length > 0) {
        for (const p of products) {
          const [confirmedStats, pendingStats] = await Promise.all([
            this.investmentRepo
              .createQueryBuilder('inv')
              .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
              .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status = :confirmed', {
                confirmed: InvestmentStatus.CONFIRMED,
              })
              .getRawOne<{ raised: string | null; investors: string | null }>(),
            this.investmentRepo
              .createQueryBuilder('inv')
              .select(
                'COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)',
                'pending',
              )
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status IN (:...pendingStatuses)', {
                pendingStatuses: [
                  InvestmentStatus.PENDING,
                  InvestmentStatus.PROCESSING,
                ],
              })
              .getRawOne<{ pending: string | null }>(),
          ]);

          rows.push({
            id: `${a.id}:${p.id}`,
            assetId: a.id,
            productId: p.id,
            name: a.title,
            trancheName: p.productName || p.offeringStructure || null,
            target: Number(p.targetRaise ?? a.totalValue) || 0,
            raised: parseFloat(confirmedStats?.raised || '0') || 0,
            pendingAmount: parseFloat(pendingStats?.pending || '0') || 0,
            investors: parseInt(confirmedStats?.investors || '0', 10) || 0,
            status: a.status,
          });
        }
      } else {
        const [confirmedStats, pendingStats] = await Promise.all([
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
            .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status = :confirmed', {
              confirmed: InvestmentStatus.CONFIRMED,
            })
            .getRawOne<{ raised: string | null; investors: string | null }>(),
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'pending')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status IN (:...pendingStatuses)', {
              pendingStatuses: [
                InvestmentStatus.PENDING,
                InvestmentStatus.PROCESSING,
              ],
            })
            .getRawOne<{ pending: string | null }>(),
        ]);

        rows.push({
          id: a.id,
          assetId: a.id,
          productId: null,
          trancheName: null,
          name: a.title,
          target: Number(a.totalValue) || 0,
          raised: parseFloat(confirmedStats?.raised || '0') || 0,
          pendingAmount: parseFloat(pendingStats?.pending || '0') || 0,
          investors: parseInt(confirmedStats?.investors || '0', 10) || 0,
          status: a.status,
        });
      }
    }

    return rows;
  }

  async getPartnerFunding(
    userId: string,
    productId?: string,
    requestedOrgId?: string,
  ) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      relations: ['products'],
      order: { createdAt: 'DESC' },
    });

    const resolveStage = (
      asset: Asset,
      confirmedAmount: number,
      targetAmount: number,
    ) => {
      if (asset.status === AssetStatus.SUBMITTED) return 'Compliance';
      if (asset.status === AssetStatus.REJECTED) return 'Rejected';
      if (
        asset.status === AssetStatus.FREEZ ||
        asset.status === AssetStatus.PAID ||
        (targetAmount > 0 && confirmedAmount >= targetAmount)
      ) {
        return 'Completed';
      }
      if (asset.status === AssetStatus.APPROVED) return 'Funding';
      return 'Approved';
    };

    const rows: Array<{
      id: string;
      assetId: string;
      asset: string;
      productId: string | null;
      trancheName: string | null;
      currency: string;
      target: number;
      raised: number;
      pendingAmount: number;
      roi: number;
      investors: number;
      stage: string;
    }> = [];

    for (const a of assets) {
      const products = Array.isArray(a.products) ? a.products : [];

      if (products.length > 0) {
        for (const p of products) {
          if (productId && String(p.id) !== String(productId)) {
            continue;
          }

          const [confirmedStats, pendingStats] = await Promise.all([
            this.investmentRepo
              .createQueryBuilder('inv')
              .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
              .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status = :confirmed', {
                confirmed: InvestmentStatus.CONFIRMED,
              })
              .getRawOne<{ raised: string | null; investors: string | null }>(),
            this.investmentRepo
              .createQueryBuilder('inv')
              .select(
                'COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)',
                'pending',
              )
              .where('inv.assetId = :assetId', { assetId: a.id })
              .andWhere('inv.productId = :productId', { productId: p.id })
              .andWhere('inv.status IN (:...pendingStatuses)', {
                pendingStatuses: [
                  InvestmentStatus.PENDING,
                  InvestmentStatus.PROCESSING,
                ],
              })
              .getRawOne<{ pending: string | null }>(),
          ]);

          const raisedAmount = parseFloat(confirmedStats?.raised || '0') || 0;
          const pendingAmount = parseFloat(pendingStats?.pending || '0') || 0;
          const targetAmount = Number(p.targetRaise ?? a.totalValue) || 0;
          const trancheName = p.productName || p.offeringStructure || null;
          const roi =
            Number.isFinite(Number(p.expectedYield)) &&
            Number(p.expectedYield) > 0
              ? Number(p.expectedYield)
              : this.getAssetExpectedYield(a);

          rows.push({
            id: `${a.id}:${p.id}`,
            assetId: a.id,
            asset: a.title,
            productId: p.id,
            trancheName,
            currency: 'SAR',
            target: targetAmount,
            raised: raisedAmount,
            pendingAmount,
            roi,
            investors: parseInt(confirmedStats?.investors || '0', 10) || 0,
            stage: resolveStage(a, raisedAmount, targetAmount),
          });
        }
      } else if (!productId) {
        const [confirmedStats, pendingStats] = await Promise.all([
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'raised')
            .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status = :confirmed', {
              confirmed: InvestmentStatus.CONFIRMED,
            })
            .getRawOne<{ raised: string | null; investors: string | null }>(),
          this.investmentRepo
            .createQueryBuilder('inv')
            .select('COALESCE(SUM(CAST(inv.amount AS NUMERIC)), 0)', 'pending')
            .where('inv.assetId = :assetId', { assetId: a.id })
            .andWhere('inv.status IN (:...pendingStatuses)', {
              pendingStatuses: [
                InvestmentStatus.PENDING,
                InvestmentStatus.PROCESSING,
              ],
            })
            .getRawOne<{ pending: string | null }>(),
        ]);

        const raisedAmount = parseFloat(confirmedStats?.raised || '0') || 0;
        const pendingAmount = parseFloat(pendingStats?.pending || '0') || 0;
        const targetAmount = Number(a.totalValue) || 0;

        rows.push({
          id: a.id,
          assetId: a.id,
          asset: a.title,
          productId: null,
          trancheName: null,
          currency: 'SAR',
          target: targetAmount,
          raised: raisedAmount,
          pendingAmount,
          roi: this.getAssetExpectedYield(a),
          investors: parseInt(confirmedStats?.investors || '0', 10) || 0,
          stage: resolveStage(a, raisedAmount, targetAmount),
        });
      }
    }

    return rows;
  }

  async getPartnerDistributions(userId: string, requestedOrgId?: string) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      relations: ['products'],
      order: { updatedAt: 'DESC' },
    });

    const now = new Date();
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const defaultNextPayout = nextMonth.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });

    const results: Array<{
      id: string;
      productId: string | null;
      productName: string | null;
      trancheName: string | null;
      asset: string;
      stage: string;
      totalRaised: number;
      investors: number;
      nextPayout: string;
    }> = [];

    for (const a of assets) {
      const assetStats = await this.investmentRepo
        .createQueryBuilder('inv')
        .select('SUM(CAST(inv.amount AS NUMERIC))', 'raised')
        .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
        .where('inv.assetId = :id', { id: a.id })
        .andWhere('inv.status = :confirmed', {
          confirmed: InvestmentStatus.CONFIRMED,
        })
        .getRawOne<{ raised: string | null; investors: string | null }>();

      const assetRaisedAmount = parseFloat(assetStats?.raised || '0') || 0;
      const assetTargetAmount = Number(a.totalValue) || 0;
      const assetInvestorsCount =
        parseInt(assetStats?.investors || '0', 10) || 0;

      const getStage = (target: number, raised: number) => {
        if (a.status === AssetStatus.SUBMITTED) return 'Compliance';
        if (
          (target > 0 && raised >= target) ||
          a.status === AssetStatus.FREEZ ||
          a.status === AssetStatus.PAID
        ) {
          return 'Completed';
        }
        if (a.status === AssetStatus.APPROVED) return 'Funding';
        return 'Approved';
      };

      const products = Array.isArray(a.products) ? a.products : [];

      if (products.length > 0) {
        for (const product of products) {
          let trancheStats:
            | { raised: string | null; investors: string | null }
            | undefined;
          if (product.tokenAddress) {
            trancheStats = await this.investmentRepo
              .createQueryBuilder('inv')
              .select('SUM(CAST(inv.amount AS NUMERIC))', 'raised')
              .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
              .where('inv.assetId = :id', { id: a.id })
              .andWhere(
                'LOWER(inv.expectedTokenAddress) = LOWER(:tokenAddress)',
                {
                  tokenAddress: product.tokenAddress,
                },
              )
              .andWhere('inv.status = :confirmed', {
                confirmed: InvestmentStatus.CONFIRMED,
              })
              .getRawOne<{ raised: string | null; investors: string | null }>();
          }

          const trancheRaised =
            Number(product.funded || 0) > 0
              ? Number(product.funded)
              : parseFloat(trancheStats?.raised || '0') || 0;
          const trancheInvestors =
            Number(product.investors || 0) > 0
              ? Number(product.investors)
              : parseInt(trancheStats?.investors || '0', 10) || 0;
          const trancheTarget =
            Number(product.targetRaise || 0) > 0
              ? Number(product.targetRaise)
              : assetTargetAmount;
          const stage = getStage(trancheTarget, trancheRaised);

          results.push({
            id: a.id,
            productId: product.id,
            productName: product.productName,
            trancheName: product.productName,
            asset: a.title,
            stage,
            totalRaised: trancheRaised,
            investors: trancheInvestors,
            nextPayout: stage === 'Completed' ? defaultNextPayout : 'TBD',
          });
        }
      } else {
        const stage = getStage(assetTargetAmount, assetRaisedAmount);
        results.push({
          id: a.id,
          productId: null,
          productName: null,
          trancheName: null,
          asset: a.title,
          stage,
          totalRaised: assetRaisedAmount,
          investors: assetInvestorsCount,
          nextPayout: stage === 'Completed' ? defaultNextPayout : 'TBD',
        });
      }
    }

    return results;
  }

  async getAssetById(
    assetId: string,
    requesterId?: string,
    isAdmin = false,
    requestedOrgId?: string,
  ) {
    if (!this.isValidUuid(assetId)) throw new NotFoundException('Invalid ID');

    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user', 'products'],
    });
    if (!asset) throw new NotFoundException('Not found');

    const stats = await this.investmentRepo
      .createQueryBuilder('inv')
      .select('SUM(CAST(inv.amount AS NUMERIC))', 'raised')
      .addSelect('COUNT(DISTINCT inv.investorId)', 'investors')
      .where('inv.assetId = :id', { id: assetId })
      .andWhere('inv.status != :pending', { pending: InvestmentStatus.PENDING })
      .getRawOne<{ raised: string | null; investors: string | null }>();

    let isOrgMember = false;
    if (requesterId && asset.organizationId) {
      const membership = await this.orgService.getActiveMembershipForUser(
        requesterId,
        requestedOrgId || asset.organizationId,
      );
      isOrgMember = membership?.organization.id === asset.organizationId;
    }

    const isPartnerOwner =
      Boolean(requesterId) &&
      (requesterId === asset.partner?.user?.id || isOrgMember);

    const isInvestor = requesterId
      ? await this.investmentRepo.findOne({
          where: {
            asset: { id: assetId },
            investor: { user: { id: requesterId } },
            status: InvestmentStatus.CONFIRMED,
          },
        })
      : false;

    const hasAccess = isAdmin || isPartnerOwner || Boolean(isInvestor);

    const response = {
      ...asset,
      funding: {
        target: Number(asset.totalValue),
        raised: parseFloat(stats?.raised || '0') || 0,
        investors: parseInt(stats?.investors || '0', 10) || 0,
      },
      documents: [
        ...(asset.legalDocuments || []).map((url, i) => ({
          title: `Legal Doc ${i + 1}`,
          url: hasAccess ? url : null,
          type: 'Legal',
          locked: !hasAccess,
        })),
        ...(asset.financialDocuments || []).map((url, i) => ({
          title: `Financial Report ${i + 1}`,
          url: hasAccess ? url : null,
          type: 'Financial',
          locked: !hasAccess,
        })),
        ...(asset.otherDocuments || []).map((url, i) => ({
          title: `Supporting Doc ${i + 1}`,
          url,
          type: 'Other',
          locked: false,
        })),
      ],
    };

    if (!hasAccess) {
      const {
        legalDocuments: _legalDocs,
        financialDocuments: _financialDocs,
        ...safeResponse
      } = response;
      void _legalDocs;
      void _financialDocs;
      return safeResponse;
    }

    return response;
  }

  async getPartnerDocuments(userId: string, requestedOrgId?: string) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const assets = await this.findScopedAssets(scope, {
      order: { createdAt: 'DESC' },
    });

    const allDocs: Array<{
      id: string;
      title: string;
      type: string;
      status: string;
      uploaded: string;
      description: string;
      url: string;
    }> = [];

    assets.forEach((asset) => {
      asset.legalDocuments?.forEach((url, i) =>
        allDocs.push({
          id: `${asset.id}-legal-${i}`,
          title: `${asset.title} Legal Doc ${i + 1}`,
          type: 'Agreement',
          status: this.mapAssetStatusToDoc(asset.status),
          uploaded: new Date(asset.createdAt).toLocaleDateString('en-GB', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          }),
          description: `Official legal documentation for ${asset.title}.`,
          url,
        }),
      );
      asset.financialDocuments?.forEach((url, i) =>
        allDocs.push({
          id: `${asset.id}-fin-${i}`,
          title: `${asset.title} Financial ${i + 1}`,
          type: 'Report',
          status: this.mapAssetStatusToDoc(asset.status),
          uploaded: new Date(asset.createdAt).toLocaleDateString('en-GB', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          }),
          description: `Financial audit and projection reports for ${asset.title}.`,
          url,
        }),
      );
      asset.otherDocuments?.forEach((url, i) =>
        allDocs.push({
          id: `${asset.id}-other-${i}`,
          title: `${asset.title} Certificate ${i + 1}`,
          type: 'Certificate',
          status: this.mapAssetStatusToDoc(asset.status),
          uploaded: new Date(asset.createdAt).toLocaleDateString('en-GB', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
          }),
          description: `Additional certification docs for ${asset.title}.`,
          url,
        }),
      );
    });
    return allDocs;
  }

  async approve(
    assetId: string,
    actorUserId?: string,
    requestedOrgId?: string,
  ): Promise<Asset> {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });

    if (!asset) throw new NotFoundException('Asset not found');

    if (asset.status === AssetStatus.LIQUIDATED) {
      throw new BadRequestException('Cannot approve a liquidated asset.');
    }
    if (asset.status === AssetStatus.APPROVED) {
      throw new BadRequestException('Asset is already approved.');
    }

    asset.status = AssetStatus.APPROVED;
    const updatedAsset = await this.assetRepo.save(asset);

    const orgId = updatedAsset.organizationId || requestedOrgId || null;
    const auditActorId = actorUserId || updatedAsset.partner?.user?.id;
    if (orgId && auditActorId) {
      const actorOrgRole = await this.resolveActorOrgRole(actorUserId, orgId);
      await this.auditService.record({
        organizationId: orgId,
        actorUserId: auditActorId,
        actorOrgRole,
        action: 'ASSET_APPROVED',
        entityType: 'Asset',
        entityId: updatedAsset.id,
        metadata: { title: updatedAsset.title },
      });
    }

    if (updatedAsset.partner?.user?.id) {
      await this.notificationOrchestrator.buildAndSave(
        updatedAsset.partner.user.id,
        'asset.approved',
        { asset: updatedAsset.title },
      );
    }
    return updatedAsset;
  }

  async freeze(
    assetId: string,
    actorUserId?: string,
    requestedOrgId?: string,
  ): Promise<Asset> {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });
    if (!asset) throw new NotFoundException('Asset not found');

    if (asset.status === AssetStatus.LIQUIDATED) {
      throw new BadRequestException('Cannot freeze a liquidated asset.');
    }
    if (asset.status === AssetStatus.FREEZ) {
      throw new BadRequestException('Asset is already frozen.');
    }

    asset.status = AssetStatus.FREEZ;
    const updatedAsset = await this.assetRepo.save(asset);

    const orgId = updatedAsset.organizationId || requestedOrgId || null;
    const auditActorId = actorUserId || updatedAsset.partner?.user?.id;
    if (orgId && auditActorId) {
      const actorOrgRole = await this.resolveActorOrgRole(actorUserId, orgId);
      await this.auditService.record({
        organizationId: orgId,
        actorUserId: auditActorId,
        actorOrgRole,
        action: 'ASSET_FROZEN',
        entityType: 'Asset',
        entityId: updatedAsset.id,
        metadata: { title: updatedAsset.title },
      });
    }

    return updatedAsset;
  }

  async reject(
    assetId: string,
    reason: string,
    actorUserId?: string,
    requestedOrgId?: string,
  ): Promise<Asset> {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });
    if (!asset) throw new NotFoundException('Asset not found');

    if (asset.status === AssetStatus.LIQUIDATED) {
      throw new BadRequestException('Cannot reject a liquidated asset.');
    }

    const trimmedReason =
      reason?.trim() || 'Rejected during administrative review';
    asset.status = AssetStatus.REJECTED;
    asset.rejectionReason = trimmedReason;
    const updatedAsset = await this.assetRepo.save(asset);

    const orgId = updatedAsset.organizationId || requestedOrgId || null;
    const auditActorId = actorUserId || updatedAsset.partner?.user?.id;
    if (orgId && auditActorId) {
      const actorOrgRole = await this.resolveActorOrgRole(actorUserId, orgId);
      await this.auditService.record({
        organizationId: orgId,
        actorUserId: auditActorId,
        actorOrgRole,
        action: 'ASSET_REJECTED',
        entityType: 'Asset',
        entityId: updatedAsset.id,
        metadata: { title: updatedAsset.title, reason: trimmedReason },
      });
    }

    if (updatedAsset.partner?.user?.id) {
      try {
        await this.notificationOrchestrator.buildAndSave(
          updatedAsset.partner.user.id,
          'asset.rejected',
          {
            title: 'Asset Listing Rejected',
            message: `Your asset listing "${updatedAsset.title}" was not approved. Reason: ${trimmedReason}`,
            asset: updatedAsset.title,
            reason: trimmedReason,
            timestamp: new Date(),
          },
        );
      } catch (err: unknown) {
        this.logger.error(
          `Failed to dispatch asset rejection notification: ${this.formatError(err)}`,
        );
      }
    }

    return updatedAsset;
  }

  async getApprovedAssets(): Promise<Asset[]> {
    return this.assetRepo.find({
      where: { status: AssetStatus.APPROVED },
      relations: ['partner', 'products'],
      order: { createdAt: 'DESC' },
    });
  }

  async getByPartner(partnerId: string): Promise<Asset[]> {
    return this.assetRepo.find({
      where: { partner: { id: partnerId } },
      relations: ['partner', 'products'],
      order: { createdAt: 'DESC' },
    });
  }

  async countAssets(): Promise<number> {
    return this.assetRepo.count();
  }

  async findAllPending() {
    return this.assetRepo.find({
      where: { status: AssetStatus.SUBMITTED },
      relations: ['partner'],
    });
  }

  async getPipelineStats() {
    const [dueDiligence, approvedAssets] = await Promise.all([
      this.assetRepo.count({ where: { status: AssetStatus.SUBMITTED } }),
      this.assetRepo.find({
        where: { status: AssetStatus.APPROVED },
        relations: ['products'],
      }),
    ]);

    const awaitingTokenization = approvedAssets.filter((a) => {
      const fundedSum = (a.products || []).reduce(
        (sum, p) => sum + Number(p.funded || 0),
        0,
      );
      return fundedSum === 0;
    }).length;

    return { dueDiligence, awaitingTokenization };
  }

  async findPartnerAssetsForDistribution(
    userId: string,
    requestedOrgId?: string,
  ) {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    return this.findScopedAssets(scope, {
      relations: ['investments', 'partner', 'products'],
    });
  }
}
