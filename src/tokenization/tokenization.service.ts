import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Mutex } from 'async-mutex';
import { ethers } from 'ethers';
import { AssetToken } from './entities/asset-token.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';
import { CreateTokenizationDto } from './dto/create-tokenization.dto';
import { AssetStatus } from '../asset/enums/asset-status.enum';
import {
  OfferingStatus,
  ReviewGateStatus,
} from '../asset/enums/investment-product.enum';
import { BlockchainService } from '../blockchain/blockchain.service';
import { ConfigService } from '@nestjs/config';
import { OracleService } from 'src/secondary-market/trade/oracle.service';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationService } from 'src/organization/organization.service';

export interface TokenizationContext {
  actorUserId?: string;
  requestedOrgId?: string;
  idempotencyKey?: string;
}

export interface TokenizationResult {
  success: boolean;
  idempotentReplay?: boolean;
  productId: string;
  assetId: string;
  tokenAddress: string | null;
  treasuryAddress: string | null;
  governanceAddress: string | null;
  offeringStatus: OfferingStatus;
  message: string;
}

interface AssetWithStablecoin extends Asset {
  stablecoinAddress?: string | null;
}

function buildRemzicTokenMetadata(params: {
  assetTitle: string;
  trancheName?: string | null;
  explicitSymbol?: string | null;
  productId: string;
}) {
  const cleanAsset = (params.assetTitle || 'Prop')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .trim();
  const assetWords = cleanAsset.split(/\s+/).filter(Boolean);
  const shortAsset =
    assetWords
      .slice(0, 2)
      .map((w) => w.slice(0, 6))
      .join(' ') || 'Prop';

  const trancheRaw = (params.trancheName || 'T1').toLowerCase();
  const trancheTag = trancheRaw.includes('income')
    ? 'Inc'
    : trancheRaw.includes('growth')
      ? 'Grw'
      : trancheRaw.includes('equity')
        ? 'Eq'
        : trancheRaw.includes('debt')
          ? 'Debt'
          : trancheRaw
              .replace(/[^a-z0-9]/g, '')
              .slice(0, 2)
              .toUpperCase() || 'T1';

  const suffix =
    params.productId
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 3)
      .toUpperCase() || '001';

  // Compact ERC-20 name for UI / Blockchain Intelligence
  const tokenName = `RMZC ${shortAsset} ${trancheTag}`.slice(0, 32).trim();

  const rawExplicit = (params.explicitSymbol || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');

  if (rawExplicit && rawExplicit !== 'RMZ' && rawExplicit !== 'RXZ') {
    const normalized = rawExplicit.startsWith('RMZC-')
      ? rawExplicit.slice(0, 12)
      : `RMZC-${rawExplicit.replace(/^RMZC-?/, '').slice(0, 6)}`;
    return { name: tokenName, symbol: normalized };
  }

  // Short dynamic symbol: e.g. "RMZC-B64" (static "RMZC-" + short unique code)
  const dynamicCode = suffix;
  return {
    name: tokenName,
    symbol: `RMZC-${dynamicCode}`,
  };
}

@Injectable()
export class TokenizationService {
  private readonly logger = new Logger(TokenizationService.name);
  private readonly tokenizationMutex = new Mutex();
  private readonly completedIdempotencyResults = new Map<
    string,
    TokenizationResult
  >();

  private delay = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    @InjectRepository(AssetToken)
    private readonly tokenRepo: Repository<AssetToken>,
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(InvestmentProduct)
    private readonly productRepo: Repository<InvestmentProduct>,
    private readonly blockchainService: BlockchainService,
    private readonly configService: ConfigService,
    private readonly oracleService: OracleService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async tokenizeProduct(
    productId: string,
    dto: CreateTokenizationDto,
    context?: TokenizationContext,
  ): Promise<TokenizationResult> {
    const idempotencyScopedKey = context?.idempotencyKey
      ? `${productId}:${context.idempotencyKey}`
      : null;

    if (
      idempotencyScopedKey &&
      this.completedIdempotencyResults.has(idempotencyScopedKey)
    ) {
      return this.completedIdempotencyResults.get(idempotencyScopedKey)!;
    }

    return this.tokenizationMutex.runExclusive(async () => {
      if (
        idempotencyScopedKey &&
        this.completedIdempotencyResults.has(idempotencyScopedKey)
      ) {
        return this.completedIdempotencyResults.get(idempotencyScopedKey)!;
      }

      const product = await this.productRepo.findOne({
        where: { id: productId },
        relations: ['asset', 'partner', 'partner.user'],
      });

      if (!product) {
        throw new NotFoundException('Investment product not found.');
      }

      const asset = product.asset as AssetWithStablecoin | null;
      if (!asset) {
        throw new BadRequestException(
          'Underlying physical asset not found for this product.',
        );
      }

      if (product.tokenAddress) {
        const existingResult: TokenizationResult = {
          success: true,
          idempotentReplay: true,
          productId: product.id,
          assetId: asset.id,
          tokenAddress: product.tokenAddress,
          treasuryAddress: product.treasuryAddress ?? null,
          governanceAddress: product.governanceAddress ?? null,
          offeringStatus: product.offeringStatus,
          message: 'Investment product is already tokenized.',
        };
        if (idempotencyScopedKey) {
          this.completedIdempotencyResults.set(
            idempotencyScopedKey,
            existingResult,
          );
        }
        return existingResult;
      }

      if (asset.status !== AssetStatus.APPROVED) {
        throw new BadRequestException(
          'Physical asset must be APPROVED before tokenization.',
        );
      }
      if (product.legalReviewStatus !== ReviewGateStatus.APPROVED) {
        throw new BadRequestException(
          `Legal review must be APPROVED before tokenization (current: ${product.legalReviewStatus}).`,
        );
      }
      if (product.shariahReviewStatus !== ReviewGateStatus.APPROVED) {
        throw new BadRequestException(
          `Islamic finance (Shariah) review must be APPROVED before tokenization (current: ${product.shariahReviewStatus}).`,
        );
      }

      const registryAddress = this.configService.get<string>(
        'COMPLIANCE_CONTRACT_ADDRESS',
      );
      if (!registryAddress) {
        throw new InternalServerErrorException(
          'Compliance contract address not configured',
        );
      }

      const resolvedShares =
        dto.totalShares !== undefined && dto.totalShares !== null
          ? Number(dto.totalShares)
          : Number(product.tokenSupply);
      const sharesCount = Math.floor(resolvedShares);

      const resolvedPrice =
        dto.sharePrice !== undefined && dto.sharePrice !== null
          ? Number(dto.sharePrice)
          : product.unitPrice !== undefined && product.unitPrice !== null
            ? Number(product.unitPrice)
            : sharesCount > 0 && Number(product.targetRaise) > 0
              ? Number((Number(product.targetRaise) / sharesCount).toFixed(2))
              : NaN;
      const sharePrice = resolvedPrice;

      if (!Number.isFinite(sharesCount) || sharesCount <= 0) {
        throw new BadRequestException(
          'Total shares / tokenSupply must be greater than zero.',
        );
      }
      if (!Number.isFinite(sharePrice) || sharePrice <= 0) {
        throw new BadRequestException(
          'Share price / unitPrice must be greater than zero.',
        );
      }

      const tokenMetadata = buildRemzicTokenMetadata({
        assetTitle: asset.title,
        trancheName: product.productName,
        explicitSymbol: product.symbol,
        productId: product.id,
      });

      this.logger.log(
        `Deploying tranche pod (Name: "${tokenMetadata.name}", Symbol: ${tokenMetadata.symbol}, Price: ${sharePrice}) for product "${product.productName}" on asset "${asset.title}"`,
      );

      const totalSharesWei = (
        BigInt(sharesCount) *
        BigInt(10) ** BigInt(18)
      ).toString();

      const { tokenAddress, treasuryAddress, governanceAddress } =
        await this.blockchainService.deployAssetContract(
          tokenMetadata.name,
          tokenMetadata.symbol,
          totalSharesWei,
          product.metadataHash || 'ipfs://metadata-hash',
          registryAddress,
          asset.id,
          product.id, // unique deploymentId per tranche
        );

      if (!tokenAddress || !governanceAddress || !treasuryAddress) {
        throw new InternalServerErrorException(
          'Pod deployment failed or incomplete addresses returned.',
        );
      }

      try {
        await this.blockchainService.ensureWalletWhitelisted(treasuryAddress);
      } catch (err: unknown) {
        throw new InternalServerErrorException(
          `Vault compliance whitelisting failed: ${this.formatError(err)}`,
        );
      }

      const stablecoinDecimals = Number(
        this.configService.get<string>('STABLECOIN_DECIMALS') || '6',
      );
      const stablecoinAddress =
        asset.stablecoinAddress ||
        this.configService.get<string>('DEFAULT_STABLECOIN_ADDRESS');
      const priceInStableUnits = ethers.parseUnits(
        sharePrice.toFixed(2),
        stablecoinDecimals,
      );

      try {
        await this.blockchainService.configureTreasuryVaultPrice({
          treasuryVaultAddress: treasuryAddress,
          priceInStableUnits,
          ...(stablecoinAddress ? { stablecoinAddress } : {}),
          operationKey: `vault-price:${product.id}:${treasuryAddress.toLowerCase()}`,
        });

        if (stablecoinAddress) {
          const quotedTokens =
            await this.blockchainService.previewTreasuryVaultDeposit(
              treasuryAddress,
              stablecoinAddress,
              priceInStableUnits,
            );
          this.logger.log(
            `Vault price verified | vault=${treasuryAddress} priceInStableUnits=${priceInStableUnits.toString()} quoteFor1Unit=${quotedTokens.toString()}`,
          );
        }
      } catch (err: unknown) {
        throw new InternalServerErrorException(
          `Vault price configuration failed: ${this.formatError(err)}`,
        );
      }

      const savedProduct = await this.productRepo.manager.transaction(
        async (manager) => {
          const lockedProduct = await manager
            .createQueryBuilder(InvestmentProduct, 'p')
            .setLock('pessimistic_write')
            .where('p.id = :id', { id: product.id })
            .getOne();

          if (lockedProduct?.tokenAddress) {
            return lockedProduct;
          }

          const token = manager.create(AssetToken, {
            asset,
            product,
            totalShares: sharesCount,
            sharePrice,
            availableShares: sharesCount,
            decimals: 18,
          });

          await manager.save(token);

          product.tokenSupply = sharesCount;
          product.unitPrice = sharePrice;
          product.tokenAddress = tokenAddress;
          product.governanceAddress = governanceAddress;
          product.treasuryAddress = treasuryAddress;
          product.offeringStatus = OfferingStatus.ACTIVE;

          return manager.save(product);
        },
      );

      const orgId = asset.organizationId || context?.requestedOrgId || null;
      const effectiveActorId =
        context?.actorUserId || product.partner?.user?.id || null;
      if (orgId && effectiveActorId) {
        const membership = context?.actorUserId
          ? await this.orgService.getActiveMembershipForUser(
              context.actorUserId,
              orgId,
            )
          : null;
        await this.auditService.record({
          organizationId: orgId,
          actorUserId: effectiveActorId,
          actorOrgRole: membership?.membership.role ?? null,
          action: 'PRODUCT_TOKENIZED',
          entityType: 'InvestmentProduct',
          entityId: savedProduct.id,
          metadata: {
            assetId: asset.id,
            tokenName: tokenMetadata.name,
            tokenSymbol: savedProduct.symbol,
            tokenAddress: savedProduct.tokenAddress,
            treasuryAddress: savedProduct.treasuryAddress,
            governanceAddress: savedProduct.governanceAddress,
            totalShares: sharesCount,
            sharePrice,
            priceInStableUnits: priceInStableUnits.toString(),
          },
        });
      }

      try {
        await this.delay(1000);
        await this.oracleService.syncAssetPriceToOracle(asset.id);
      } catch (error: unknown) {
        this.logger.error(`Oracle sync failed: ${this.formatError(error)}`);
      }

      try {
        const partnerUserId = product.partner?.user?.id;
        if (partnerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            partnerUserId,
            'product.tokenized',
            {
              title: 'Tranche Tokenized Successfully',
              message: `Your product "${product.productName}" (${tokenMetadata.symbol}) on "${asset.title}" has been successfully tokenized and deployed on-chain.`,
              productId: product.id,
              assetId: asset.id,
              tokenAddress,
              timestamp: new Date(),
            },
          );
        }
      } catch (err: unknown) {
        this.logger.error(
          `Failed to send product tokenization notification: ${this.formatError(err)}`,
        );
      }

      const result: TokenizationResult = {
        success: true,
        productId: savedProduct.id,
        assetId: asset.id,
        tokenAddress: savedProduct.tokenAddress ?? null,
        treasuryAddress: savedProduct.treasuryAddress ?? null,
        governanceAddress: savedProduct.governanceAddress ?? null,
        offeringStatus: savedProduct.offeringStatus,
        message:
          'Tokenization complete. Pod deployed, vault price configured, and Oracle synced.',
      };

      if (idempotencyScopedKey) {
        this.completedIdempotencyResults.set(idempotencyScopedKey, result);
      }

      return result;
    });
  }

  async tokenizeAsset(
    assetId: string,
    dto: CreateTokenizationDto,
    context?: TokenizationContext,
  ): Promise<TokenizationResult> {
    const linkedProducts = await this.productRepo.find({
      where: { asset: { id: assetId } },
      order: { createdAt: 'ASC' },
    });

    if (linkedProducts.length === 0) {
      throw new BadRequestException(
        'Cannot tokenize asset before partner creates a structured InvestmentProduct tranche.',
      );
    }

    const targetProduct =
      linkedProducts.find((p) => !p.tokenAddress) || linkedProducts[0];
    return this.tokenizeProduct(targetProduct.id, dto, context);
  }
}
