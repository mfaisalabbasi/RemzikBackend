import { Injectable, Logger } from '@nestjs/common';
import { DataSource, IsNull } from 'typeorm';
import { AssetStatus } from '../../../asset/enums/asset-status.enum';
import { OfferingStatus } from '../../../asset/enums/investment-product.enum';
import { InvestmentProduct } from '../../../asset/investment-product.entity';

@Injectable()
export class AssetEventHandler {
  private readonly logger = new Logger(AssetEventHandler.name);

  constructor(private readonly dataSource: DataSource) {}

  async handleAssetPodDeployed(
    tokenAddress: string,
    treasuryAddress: string,
    governanceAddress: string,
    assetName: string,
    txHash: string,
  ): Promise<void> {
    const productRepo = this.dataSource.getRepository(InvestmentProduct);

    try {
      // 1. Exact match by tokenAddress or tranche productName
      let product = await productRepo.findOne({
        where: [{ tokenAddress }, { productName: assetName }],
        relations: ['asset'],
      });

      // 2. Fallback only if a single un-tokenized tranche exists for an APPROVED asset matching assetName
      if (!product) {
        const candidates = await productRepo.find({
          where: {
            tokenAddress: IsNull(),
            asset: { title: assetName, status: AssetStatus.APPROVED },
          },
          relations: ['asset'],
          order: { createdAt: 'ASC' },
        });

        if (candidates.length === 1) {
          product = candidates[0];
        } else if (candidates.length > 1) {
          this.logger.warn(
            `⚠️ Ambiguous AssetPodDeployed for "${assetName}" (${candidates.length} un-tokenized tranches found). Skipping fallback sync; Token: ${tokenAddress}, Tx: ${txHash}`,
          );
          return;
        }
      }

      if (!product) {
        this.logger.warn(
          `⚠️ AssetPodDeployed event received for "${assetName}" (Token: ${tokenAddress}), but no matching product tranche found in DB. (Tx: ${txHash})`,
        );
        return;
      }

      const alreadySynced =
        product.tokenAddress?.toLowerCase() === tokenAddress.toLowerCase() &&
        product.treasuryAddress?.toLowerCase() ===
          treasuryAddress.toLowerCase() &&
        product.governanceAddress?.toLowerCase() ===
          governanceAddress.toLowerCase() &&
        product.offeringStatus === OfferingStatus.ACTIVE;

      if (alreadySynced) {
        return;
      }

      product.tokenAddress = tokenAddress;
      product.treasuryAddress = treasuryAddress;
      product.governanceAddress = governanceAddress;
      if (product.offeringStatus !== OfferingStatus.COMPLETED) {
        product.offeringStatus = OfferingStatus.ACTIVE;
      }

      await productRepo.save(product);

      this.logger.log(
        `✅ [Synced] Tranche Pod synced for "${product.productName}" (Asset: ${product.asset?.title}) -> Token: ${tokenAddress} (Tx: ${txHash})`,
      );
    } catch (error: any) {
      this.logger.error(
        `❌ Failed to handle AssetPodDeployed event for token ${tokenAddress}: ${error.message}`,
        error.stack,
      );
    }
  }
}
