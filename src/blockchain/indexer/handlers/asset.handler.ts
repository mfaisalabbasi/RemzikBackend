import { Injectable, Logger } from '@nestjs/common';
import { DataSource, IsNull } from 'typeorm';
import { AssetStatus } from '../../../asset/enums/asset-status.enum';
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
      // Find matching product tranche by tokenAddress, productName, or parent asset title
      let product = await productRepo.findOne({
        where: [
          { tokenAddress },
          { productName: assetName },
          { asset: { title: assetName, status: AssetStatus.APPROVED } },
        ],
        relations: ['asset'],
      });

      if (!product) {
        // Fallback: Pick the oldest un-tokenized product on an APPROVED physical asset
        product = await productRepo.findOne({
          where: {
            tokenAddress: IsNull(),
            asset: { status: AssetStatus.APPROVED },
          },
          relations: ['asset'],
          order: { createdAt: 'ASC' },
        });
      }

      if (!product) {
        this.logger.warn(
          `⚠️ AssetPodDeployed event received for "${assetName}" (Token: ${tokenAddress}), but no matching product tranche found in DB. (Tx: ${txHash})`,
        );
        return;
      }

      // Check if already fully in sync to avoid redundant DB writes
      if (
        product.tokenAddress === tokenAddress &&
        product.treasuryAddress === treasuryAddress &&
        product.governanceAddress === governanceAddress
      ) {
        return;
      }

      // Self-healing sync onto the tranche product
      product.tokenAddress = tokenAddress;
      product.treasuryAddress = treasuryAddress;
      product.governanceAddress = governanceAddress;

      await productRepo.save(product);

      this.logger.log(
        `✅ [Self-Healed] Tranche Pod successfully synced for "${product.productName}" (Asset: ${product.asset?.title}) -> Token: ${tokenAddress} (Tx: ${txHash})`,
      );
    } catch (error: any) {
      this.logger.error(
        `❌ Failed to handle AssetPodDeployed event for token ${tokenAddress}: ${error.message}`,
        error.stack,
      );
    }
  }
}
