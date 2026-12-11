import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, Repository } from 'typeorm';
import { Asset } from './asset.entity';
import { InvestmentProduct } from './investment-product.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { AssetStatus } from './enums/asset-status.enum';
import {
  EligibilityTier,
  OfferingStatus,
  ReviewGateStatus,
} from './enums/investment-product.enum';
import { CreateInvestmentProductDto } from './dto/create-investment-product.dto';
import { UpdateProductReviewDto } from './dto/update-product-review.dto';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

interface ProductScope {
  partner: PartnerProfile | null;
  organizationId: string | null;
  orgRole: OrganizationRole | null;
}

const PRODUCT_STRUCTURER_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.ORIGINATOR,
];

const PRODUCT_REVIEWER_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.COMPLIANCE,
];

@Injectable()
export class InvestmentProductService {
  private readonly logger = new Logger(InvestmentProductService.name);

  constructor(
    @InjectRepository(InvestmentProduct)
    private readonly productRepo: Repository<InvestmentProduct>,
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(PartnerProfile)
    private readonly partnerRepo: Repository<PartnerProfile>,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private async resolveScope(
    userId: string,
    requestedOrgId?: string,
  ): Promise<ProductScope | null> {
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
      };
    }

    if (!directPartner) return null;

    return {
      partner: directPartner,
      organizationId: null,
      orgRole: null,
    };
  }

  private doesAssetBelongToScope(asset: Asset, scope: ProductScope): boolean {
    if (scope.organizationId && asset.organizationId === scope.organizationId) {
      return true;
    }
    if (scope.partner?.id && asset.partner?.id === scope.partner.id) {
      return true;
    }
    return false;
  }

  private computeOfferingStatus(
    legal: ReviewGateStatus,
    shariah: ReviewGateStatus,
    current?: OfferingStatus,
  ): OfferingStatus {
    if (
      current === OfferingStatus.ACTIVE ||
      current === OfferingStatus.COMPLETED
    ) {
      return current;
    }
    if (
      legal === ReviewGateStatus.REJECTED ||
      shariah === ReviewGateStatus.REJECTED
    ) {
      return OfferingStatus.REJECTED;
    }
    if (
      legal === ReviewGateStatus.APPROVED &&
      shariah === ReviewGateStatus.APPROVED
    ) {
      return OfferingStatus.APPROVED;
    }
    return OfferingStatus.PENDING_APPROVAL;
  }

  private resolveTokenEconomics(
    targetRaise: number,
    tokenSupply?: number,
    unitPrice?: number,
  ): { tokenSupply: number | null; unitPrice: number | null } {
    const hasSupply = typeof tokenSupply === 'number' && tokenSupply > 0;
    const hasPrice = typeof unitPrice === 'number' && unitPrice > 0;

    if (!hasSupply && !hasPrice) {
      return { tokenSupply: null, unitPrice: null };
    }

    if (hasSupply && !hasPrice) {
      const derivedUnitPrice =
        Math.round((targetRaise / tokenSupply!) * 100) / 100;
      return { tokenSupply: tokenSupply!, unitPrice: derivedUnitPrice };
    }

    if (!hasSupply && hasPrice) {
      const derivedSupply =
        Math.floor((targetRaise / unitPrice!) * 10000) / 10000;
      return { tokenSupply: derivedSupply, unitPrice: unitPrice! };
    }

    const roundedPrice = Math.round(unitPrice! * 100) / 100;
    const calculatedTotal = roundedPrice * tokenSupply!;
    const diff = Math.abs(targetRaise - calculatedTotal);

    if (diff > 0.05) {
      throw new BadRequestException(
        `Math Mismatch: unitPrice (${roundedPrice}) * tokenSupply (${tokenSupply}) = ${calculatedTotal}, ` +
          `which differs from targetRaise (${targetRaise}) by more than 0.05.`,
      );
    }

    return { tokenSupply: tokenSupply!, unitPrice: roundedPrice };
  }

  async createProductForAsset(
    userId: string,
    assetId: string,
    dto: CreateInvestmentProductDto,
    requestedOrgId?: string,
  ): Promise<InvestmentProduct> {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope || !scope.partner) {
      throw new BadRequestException(
        'Partner profile or active organization context required',
      );
    }

    if (scope.orgRole && !PRODUCT_STRUCTURER_ROLES.includes(scope.orgRole)) {
      throw new ForbiddenException(
        `Role ${scope.orgRole} cannot structure investment products. Required: ORG_ADMIN or ORIGINATOR.`,
      );
    }

    if (
      scope.partner.user?.isActive === false ||
      scope.partner.status === 'FROZEN'
    ) {
      throw new BadRequestException(
        'Action blocked: Your account or partner profile is currently inactive or frozen.',
      );
    }

    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner'],
    });
    if (!asset) {
      throw new NotFoundException('Underlying asset not found');
    }
    if (!this.doesAssetBelongToScope(asset, scope)) {
      throw new ForbiddenException(
        'You can only structure investment products on your organization or partner assets',
      );
    }
    if (asset.status !== AssetStatus.APPROVED) {
      throw new BadRequestException(
        'Physical asset must pass due diligence (APPROVED) before structuring an investment product.',
      );
    }

    const targetRaise = Number(dto.targetRaise);
    const minimumInvestment = Number(dto.minimumInvestment);
    if (minimumInvestment > targetRaise) {
      throw new BadRequestException(
        'Minimum investment cannot exceed the tranche target raise.',
      );
    }

    const { tokenSupply, unitPrice } = this.resolveTokenEconomics(
      targetRaise,
      dto.tokenSupply,
      dto.unitPrice,
    );

    const legalReviewStatus =
      dto.legalReviewStatus ?? ReviewGateStatus.PENDING_REVIEW;
    const shariahReviewStatus =
      dto.shariahReviewStatus ?? ReviewGateStatus.PENDING_REVIEW;
    const offeringStatus = this.computeOfferingStatus(
      legalReviewStatus,
      shariahReviewStatus,
    );

    const product = this.productRepo.create({
      asset,
      partner: scope.partner,
      productName: dto.productName.trim(),
      offeringStructure: dto.offeringStructure,
      minimumInvestment,
      targetRaise,
      durationMonths: Number(dto.durationMonths),
      expectedYield: Number(dto.expectedYield ?? 0),
      managementFeePercent: Number(dto.managementFeePercent ?? 0),
      eligibilityTier: dto.eligibilityTier ?? EligibilityTier.INSTITUTIONAL,
      riskDisclosureSummary: dto.riskDisclosureSummary.trim(),
      legalReviewStatus,
      shariahReviewStatus,
      offeringStatus,
      tokenSupply,
      unitPrice,
      symbol: dto.symbol ? dto.symbol.trim().toUpperCase() : null,
      metadataHash: dto.metadataHash ?? null,
      funded: 0,
      investors: 0,
    });

    const saved = await this.productRepo.save(product);

    const effectiveOrgId = scope.organizationId || asset.organizationId || null;
    if (effectiveOrgId) {
      await this.auditService.record({
        organizationId: effectiveOrgId,
        actorUserId: userId,
        actorOrgRole: scope.orgRole,
        action: 'INVESTMENT_PRODUCT_CREATED',
        entityType: 'InvestmentProduct',
        entityId: saved.id,
        metadata: {
          assetId: asset.id,
          productName: saved.productName,
          targetRaise: saved.targetRaise,
          offeringStructure: saved.offeringStructure,
        },
      });
    }

    this.logger.log(
      `InvestmentProduct ${saved.id} created on Asset ${asset.id} by Partner ${scope.partner.id} (org: ${effectiveOrgId ?? 'legacy'})`,
    );
    return saved;
  }

  async getPartnerProducts(
    userId: string,
    requestedOrgId?: string,
  ): Promise<InvestmentProduct[]> {
    const scope = await this.resolveScope(userId, requestedOrgId);
    if (!scope) return [];

    const qb = this.productRepo
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.asset', 'asset')
      .leftJoinAndSelect('product.partner', 'partner')
      .orderBy('product.createdAt', 'DESC');

    if (scope.organizationId) {
      qb.where(
        new Brackets((sub) => {
          sub.where('asset.organizationId = :orgId', {
            orgId: scope.organizationId,
          });
          if (scope.partner?.id) {
            sub.orWhere(
              'product.partnerId = :partnerId AND asset.organizationId IS NULL',
              { partnerId: scope.partner.id },
            );
          }
        }),
      );
    } else if (scope.partner?.id) {
      qb.where('product.partnerId = :partnerId', {
        partnerId: scope.partner.id,
      });
    } else {
      return [];
    }

    return qb.getMany();
  }

  async getProductsByAsset(
    assetId: string,
    requesterId?: string,
    isAdmin = false,
    requestedOrgId?: string,
  ): Promise<InvestmentProduct[]> {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });
    if (!asset) {
      throw new NotFoundException('Asset not found');
    }

    if (!isAdmin) {
      if (!requesterId) {
        throw new ForbiddenException('Authentication required');
      }
      const scope = await this.resolveScope(requesterId, requestedOrgId);
      const isDirectOwner = asset.partner?.user?.id === requesterId;
      const inScope = scope ? this.doesAssetBelongToScope(asset, scope) : false;
      if (!isDirectOwner && !inScope && asset.status !== AssetStatus.APPROVED) {
        throw new ForbiddenException('Access denied to asset tranches');
      }
    }

    return this.productRepo.find({
      where: { asset: { id: assetId } },
      relations: ['asset'],
      order: { createdAt: 'DESC' },
    });
  }

  async updateProductReviews(
    productId: string,
    dto: UpdateProductReviewDto,
    actorUserId?: string,
    requestedOrgId?: string,
  ): Promise<InvestmentProduct> {
    const product = await this.productRepo.findOne({
      where: { id: productId },
      relations: ['asset', 'partner', 'partner.user'],
    });
    if (!product) {
      throw new NotFoundException('Investment product not found');
    }

    if (
      product.tokenAddress &&
      (dto.legalReviewStatus || dto.shariahReviewStatus)
    ) {
      throw new BadRequestException(
        'Cannot modify compliance review gates on an already tokenized product.',
      );
    }

    const orgId = product.asset?.organizationId || requestedOrgId || null;

    let actorOrgRole: OrganizationRole | null = null;
    if (actorUserId) {
      const membership = await this.orgService.getActiveMembershipForUser(
        actorUserId,
        orgId || undefined,
      );
      actorOrgRole = membership?.membership.role ?? null;
      if (actorOrgRole && !PRODUCT_REVIEWER_ROLES.includes(actorOrgRole)) {
        throw new ForbiddenException(
          `Role ${actorOrgRole} cannot update compliance/legal review gates. Required: ORG_ADMIN or COMPLIANCE.`,
        );
      }
    }

    if (dto.legalReviewStatus) {
      product.legalReviewStatus = dto.legalReviewStatus;
    }
    if (dto.shariahReviewStatus) {
      product.shariahReviewStatus = dto.shariahReviewStatus;
    }

    const hasRejectedGate =
      product.legalReviewStatus === ReviewGateStatus.REJECTED ||
      product.shariahReviewStatus === ReviewGateStatus.REJECTED;

    if (
      hasRejectedGate &&
      (dto.offeringStatus === OfferingStatus.APPROVED ||
        dto.offeringStatus === OfferingStatus.ACTIVE)
    ) {
      throw new BadRequestException(
        'Cannot approve or activate a product while Legal or Islamic Finance review is REJECTED.',
      );
    }

    const computed = this.computeOfferingStatus(
      product.legalReviewStatus,
      product.shariahReviewStatus,
      product.offeringStatus,
    );

    if (dto.offeringStatus === OfferingStatus.ACTIVE) {
      if (
        product.asset?.status !== AssetStatus.APPROVED ||
        product.legalReviewStatus !== ReviewGateStatus.APPROVED ||
        product.shariahReviewStatus !== ReviewGateStatus.APPROVED
      ) {
        throw new BadRequestException(
          'Cannot activate offering until Asset, Legal Review, and Islamic Finance Review are all APPROVED.',
        );
      }
      product.offeringStatus = OfferingStatus.ACTIVE;
    } else if (dto.offeringStatus === OfferingStatus.APPROVED) {
      if (
        product.legalReviewStatus !== ReviewGateStatus.APPROVED ||
        product.shariahReviewStatus !== ReviewGateStatus.APPROVED
      ) {
        throw new BadRequestException(
          'Both Legal Review and Islamic Finance Review must be APPROVED before approving the offering.',
        );
      }
      product.offeringStatus = OfferingStatus.APPROVED;
    } else {
      product.offeringStatus = dto.offeringStatus ?? computed;
    }

    const saved = await this.productRepo.save(product);

    const effectiveActorId = actorUserId || product.partner?.user?.id || null;
    if (orgId && effectiveActorId) {
      await this.auditService.record({
        organizationId: orgId,
        actorUserId: effectiveActorId,
        actorOrgRole: actorOrgRole,
        action: 'INVESTMENT_PRODUCT_REVIEW_UPDATED',
        entityType: 'InvestmentProduct',
        entityId: saved.id,
        metadata: {
          legalReviewStatus: saved.legalReviewStatus,
          shariahReviewStatus: saved.shariahReviewStatus,
          offeringStatus: saved.offeringStatus,
          ...(dto.rejectionReason?.trim()
            ? { rejectionReason: dto.rejectionReason.trim() }
            : {}),
        },
      });
    }

    return saved;
  }
}
