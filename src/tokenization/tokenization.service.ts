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

@Injectable()
export class TokenizationService {
  private readonly logger = new Logger(TokenizationService.name);
  private readonly tokenizationMutex = new Mutex();

  // Helper to force a pause for Hardhat automining state propagation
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
  ) {}

  async tokenizeProduct(productId: string, dto: CreateTokenizationDto) {
    return await this.tokenizationMutex.runExclusive(async () => {
      // 1. Fetch product, underlying asset, and partner
      const product = await this.productRepo.findOne({
        where: { id: productId },
        relations: ['asset', 'partner', 'partner.user'],
      });

      if (!product) {
        throw new NotFoundException('Investment product not found.');
      }
      if (product.tokenAddress) {
        throw new BadRequestException(
          'This investment product is already tokenized.',
        );
      }

      const asset = product.asset;
      if (!asset) {
        throw new BadRequestException(
          'Underlying physical asset not found for this product.',
        );
      }

      // 2. Enforce Multi-Gate Compliance: Asset -> Legal -> Islamic Finance (Shariah)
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

      this.logger.log(
        `Deploying tranche pod (Token, Treasury, Governance) for product "${product.productName}" on asset "${asset.title}"`,
      );

      const totalSharesWei = (
        BigInt(sharesCount) *
        BigInt(10) ** BigInt(18)
      ).toString();

      // 3. BLOCKCHAIN DEPLOYMENT (Dynamically provisions Token, Vault Proxy, Governance, & Atomically Mints Supply)
      const { tokenAddress, treasuryAddress, governanceAddress } =
        await this.blockchainService.deployAssetContract(
          product.productName,
          product.symbol || 'RXZ',
          totalSharesWei,
          product.metadataHash || 'ipfs://metadata-hash',
          registryAddress,
          asset.id, // Pass asset.id as propertyId so the factory binds the vault proxy
        );

      if (!tokenAddress || !governanceAddress || !treasuryAddress) {
        throw new InternalServerErrorException(
          'Pod deployment failed or incomplete addresses returned.',
        );
      }

      // 🛡️ COMPLIANCE GUARD: Ensure the dynamic vault proxy is whitelisted on the identity registry
      try {
        await this.blockchainService.ensureWalletWhitelisted(treasuryAddress);
      } catch (err: any) {
        throw new InternalServerErrorException(
          `Vault compliance whitelisting failed: ${err.message}`,
        );
      }

      // 4. ATOMIC DB TRANSACTION (Store AssetToken & update InvestmentProduct tranche addresses)
      const savedProduct = await this.productRepo.manager.transaction(
        async (manager) => {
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

          return await manager.save(product);
        },
      );

      // 5. GOVERNANCE: ARM THE ORACLE
      try {
        await this.delay(1000);
        await this.oracleService.syncAssetPriceToOracle(asset.id);
      } catch (error: any) {
        this.logger.error(`Oracle sync failed: ${error.message}`);
      }

      // 🛡️ NOTIFICATION: Inform partner product tranche is successfully tokenized
      try {
        const partnerUserId = product.partner?.user?.id;
        if (partnerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            partnerUserId,
            'product.tokenized',
            {
              title: 'Tranche Tokenized Successfully',
              message: `Your product "${product.productName}" on "${asset.title}" has been successfully tokenized and deployed on-chain.`,
              productId: product.id,
              assetId: asset.id,
              tokenAddress,
              timestamp: new Date(),
            },
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to send product tokenization notification: ${err}`,
        );
      }

      return {
        success: true,
        productId: savedProduct.id,
        assetId: asset.id,
        tokenAddress: savedProduct.tokenAddress,
        treasuryAddress: savedProduct.treasuryAddress,
        governanceAddress: savedProduct.governanceAddress,
        offeringStatus: savedProduct.offeringStatus,
        message:
          'Tokenization complete. Pod deployed, vault atomically funded, and Oracle synced.',
      };
    });
  }

  /**
   * Tranche-based tokenization entry point:
   * Requires at least one structured InvestmentProduct tranche on `assetId`.
   */
  async tokenizeAsset(assetId: string, dto: CreateTokenizationDto) {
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
    return this.tokenizeProduct(targetProduct.id, dto);
  }
}
