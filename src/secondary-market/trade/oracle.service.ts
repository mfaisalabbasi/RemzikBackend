import {
  Injectable,
  Logger,
  InternalServerErrorException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ethers } from 'ethers';
import { Mutex } from 'async-mutex';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { AssetStatus } from 'src/asset/enums/asset-status.enum';

interface ChainTxReceipt {
  hash?: string;
  transactionHash?: string;
}

@Injectable()
export class OracleService {
  private readonly logger = new Logger(OracleService.name);
  private readonly mutex = new Mutex();

  constructor(
    @InjectRepository(Asset)
    private readonly assetRepo: Repository<Asset>,
    @InjectRepository(InvestmentProduct)
    private readonly productRepo: Repository<InvestmentProduct>,
    private readonly blockchainService: BlockchainService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private resolveTargetProduct(
    products: InvestmentProduct[],
    productId?: string | null,
  ): InvestmentProduct | undefined {
    if (!Array.isArray(products) || products.length === 0) return undefined;

    if (productId) {
      return products.find((p) => p.id === productId);
    }

    return (
      [...products]
        .filter((p) => Boolean(p.tokenAddress))
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )[0] ||
      [...products].sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )[0]
    );
  }

  /**
   * Synchronizes the tranche/product price bands with the on-chain PriceOracle.
   * Calculates a 10% buffer for price fluctuations.
   */
  async syncAssetPriceToOracle(
    assetId: string,
    productId?: string | null,
  ): Promise<string> {
    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['products'],
    });

    if (!asset) {
      throw new InternalServerErrorException(`Asset ${assetId} not found.`);
    }

    const targetProduct = this.resolveTargetProduct(
      asset.products || [],
      productId,
    );

    const tokenAddress = targetProduct?.tokenAddress;
    if (!tokenAddress) {
      throw new InternalServerErrorException(
        `Asset ${assetId}${productId ? ` (product ${productId})` : ''} has no tokenized investment product with a token address.`,
      );
    }

    const rawPrice = targetProduct?.unitPrice;
    const priceString =
      rawPrice !== null && rawPrice !== undefined ? String(rawPrice) : '';

    if (!priceString || Number(priceString) <= 0) {
      throw new InternalServerErrorException(
        `Invalid unit price for product ${targetProduct?.id} on asset ${assetId}: ${priceString}`,
      );
    }

    const price = ethers.parseUnits(priceString, 18);
    const min = (price * 90n) / 100n;
    const max = (price * 110n) / 100n;

    return this.mutex.runExclusive(async () => {
      try {
        this.logger.log(
          `Syncing price band to Oracle for product ${targetProduct.id} (asset: ${assetId})`,
        );

        const receipt = (await this.blockchainService.updatePriceBandOnChain(
          tokenAddress,
          min.toString(),
          max.toString(),
        )) as ChainTxReceipt;

        const txHash = String(receipt?.hash || receipt?.transactionHash || '')
          .trim()
          .toLowerCase();

        await this.productRepo.update(targetProduct.id, {
          lastPriceSync: new Date(),
        });
        await this.assetRepo.update(assetId, {
          status: AssetStatus.APPROVED,
        });

        this.logger.log(
          `Price sync successful for asset ${assetId} (product: ${targetProduct.id}). Hash: ${txHash}`,
        );
        return txHash;
      } catch (error: unknown) {
        this.logger.error(
          `Blockchain failure for asset ${assetId}: ${this.formatError(error)}`,
        );

        await this.assetRepo.update(assetId, {
          status: AssetStatus.SYNC_PENDING,
        });

        throw new InternalServerErrorException(
          `Blockchain price sync failed for asset ${assetId}.`,
        );
      }
    });
  }
}
