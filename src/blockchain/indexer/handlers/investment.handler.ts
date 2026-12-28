import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ethers } from 'ethers';
import { Investment } from '../../../investment/investment.entity';
import { InvestmentStatus } from '../../../investment/enums/investment-status.enum';
import { OwnershipService } from '../../../ownership/ownership.service';
import { Ownership } from '../../../ownership/ownership.entity';
import { Asset } from '../../../asset/asset.entity';
import { InvestmentProduct } from '../../../asset/investment-product.entity';
import { InvestorProfile } from '../../../investor/investor.entity';
import { AssetToken } from '../../../tokenization/entities/asset-token.entity';

@Injectable()
export class InvestmentHandler {
  private readonly logger = new Logger(InvestmentHandler.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly ownershipService: OwnershipService,
  ) {}

  async handleEvent(eventData: {
    tokenAddress: string;
    treasuryAddress: string;
    recipientWallet: string;
    amountUnits: string;
    txHash: string;
    blockNumber: number;
  }): Promise<void> {
    const {
      tokenAddress,
      treasuryAddress,
      recipientWallet,
      amountUnits,
      txHash,
      blockNumber,
    } = eventData;

    const normalizedTxHash = String(txHash || '')
      .trim()
      .toLowerCase();
    if (!/^0x[a-f0-9]{64}$/.test(normalizedTxHash)) {
      this.logger.warn(`Ignoring indexer event with invalid txHash: ${txHash}`);
      return;
    }

    await this.dataSource.transaction(async (manager: EntityManager) => {
      const effectInserted = await manager
        .createQueryBuilder()
        .insert()
        .into('settlement_effects')
        .values({ effectKey: `indexer-tx:${normalizedTxHash}` })
        .orIgnore()
        .execute();

      if (effectInserted.identifiers.length === 0) {
        this.logger.warn(
          `Indexer tx ${normalizedTxHash} already settled; skipping duplicate mutation.`,
        );
        return;
      }

      const existingInvestment = await manager
        .createQueryBuilder(Investment, 'inv')
        .setLock('pessimistic_write')
        .where('LOWER(inv.txHash) = :txHash', { txHash: normalizedTxHash })
        .getOne();

      if (existingInvestment) {
        if (existingInvestment.status === InvestmentStatus.CONFIRMED) {
          this.logger.warn(
            `Transaction ${txHash} already confirmed. Skipping duplicate asset/share mutation.`,
          );
          return;
        }

        if (
          existingInvestment.status === InvestmentStatus.PENDING ||
          existingInvestment.status === InvestmentStatus.PROCESSING
        ) {
          existingInvestment.status = InvestmentStatus.CONFIRMED;
          existingInvestment.txHash = normalizedTxHash;
          existingInvestment.blockNumber = String(blockNumber);
          existingInvestment.failureReason = undefined;
          existingInvestment.failedAt = undefined;
          existingInvestment.confirmedAt =
            existingInvestment.confirmedAt || new Date();
          await manager.save(Investment, existingInvestment);
          this.logger.warn(
            `Transaction ${txHash} already recorded on active investment ${existingInvestment.id}; marked CONFIRMED.`,
          );
          return;
        }
      }

      const investor = await manager
        .createQueryBuilder(InvestorProfile, 'investor')
        .innerJoinAndSelect('investor.user', 'user')
        .where('LOWER(user.walletAddress) = LOWER(:wallet)', {
          wallet: recipientWallet,
        })
        .getOne();

      if (!investor) {
        this.logger.error(
          `Investor profile not found for wallet: ${recipientWallet}`,
        );
        return;
      }

      const product = await manager
        .createQueryBuilder(InvestmentProduct, 'product')
        .leftJoinAndSelect('product.asset', 'asset')
        .where('LOWER(product.tokenAddress) = LOWER(:tokenAddress)', {
          tokenAddress,
        })
        .getOne();

      const asset = product?.asset;
      if (!product || !asset) {
        this.logger.error(
          `InvestmentProduct or Asset not found in DB for token address: ${tokenAddress}`,
        );
        return;
      }

      const token = await manager
        .createQueryBuilder(AssetToken, 'token')
        .setLock('pessimistic_write')
        .where('token.productId = :productId', { productId: product.id })
        .getOne();

      const decimals = Number.isInteger(Number(token?.decimals))
        ? Number(token?.decimals)
        : 18;
      let parsedUnits = 0;
      try {
        parsedUnits = Number(ethers.formatUnits(amountUnits, decimals));
      } catch {
        this.logger.error(
          `Invalid amountUnits "${amountUnits}" (decimals=${decimals}) in event for tx ${txHash}`,
        );
        return;
      }

      if (!Number.isFinite(parsedUnits) || parsedUnits <= 0) {
        this.logger.error(
          `Invalid parsed units "${parsedUnits}" from "${amountUnits}" in event for tx ${txHash}`,
        );
        return;
      }

      const unitPrice = Number(product.unitPrice || token?.sharePrice || 0);
      const totalCost = parsedUnits * unitPrice;

      const deductAvailableSharesIfNeeded = async (
        unitsToDeduct: number,
        strictAvailability: boolean,
      ): Promise<boolean> => {
        if (!token) {
          return true;
        }

        const currentAvailable = Number(token.availableShares ?? 0);

        if (strictAvailability && currentAvailable < unitsToDeduct) {
          this.logger.error(
            `Late tx ${txHash} arrived after timeout, but only ${currentAvailable} of ${unitsToDeduct} shares remain available on token ${token.id}. Manual reconciliation required.`,
          );
          return false;
        }

        token.availableShares = Math.max(0, currentAvailable - unitsToDeduct);
        await manager.save(AssetToken, token);
        return true;
      };

      const applyTrancheFundingAndOwnership = async (
        unitsToAllocate: number,
        costToAdd: number,
        settlementRef: string,
      ): Promise<void> => {
        const lockedProduct = await manager
          .createQueryBuilder(InvestmentProduct, 'p')
          .setLock('pessimistic_write')
          .where('p.id = :id', { id: product.id })
          .getOne();

        if (lockedProduct) {
          lockedProduct.funded = Number(lockedProduct.funded || 0) + costToAdd;

          const existingOwnership = await manager.findOne(Ownership, {
            where: {
              investorId: investor.id,
              assetId: asset.id,
              productId: product.id,
            },
          });

          if (!existingOwnership) {
            lockedProduct.investors = Number(lockedProduct.investors || 0) + 1;
          }

          await manager.save(InvestmentProduct, lockedProduct);
        }

        await this.ownershipService.addShares(
          investor,
          asset,
          unitsToAllocate,
          manager,
          product.id,
          settlementRef,
        );
      };

      const activeIntent = await manager
        .createQueryBuilder(Investment, 'inv')
        .setLock('pessimistic_write')
        .where('inv.investorId = :investorId', { investorId: investor.id })
        .andWhere('inv.status IN (:...statuses)', {
          statuses: [InvestmentStatus.PENDING, InvestmentStatus.PROCESSING],
        })
        .andWhere('(inv.txHash IS NULL OR inv.txHash NOT LIKE :hexPrefix)', {
          hexPrefix: '0x%',
        })
        .andWhere('inv.productId = :productId', { productId: product.id })
        .andWhere(
          '(inv.expectedVaultAddress IS NULL OR LOWER(inv.expectedVaultAddress) = LOWER(:vault))',
          { vault: treasuryAddress },
        )
        .orderBy('inv.createdAt', 'ASC')
        .getOne();

      if (activeIntent) {
        const allocatedUnits = Number(activeIntent.units || parsedUnits);
        const allocatedCost = Number(activeIntent.amount || totalCost);

        activeIntent.txHash = normalizedTxHash;
        activeIntent.productId = activeIntent.productId || product.id;
        activeIntent.blockNumber = String(blockNumber);
        activeIntent.status = InvestmentStatus.CONFIRMED;
        activeIntent.failureReason = undefined;
        activeIntent.failedAt = undefined;
        activeIntent.confirmedAt = new Date();
        await manager.save(Investment, activeIntent);

        await applyTrancheFundingAndOwnership(
          allocatedUnits,
          allocatedCost,
          `inv:${activeIntent.id}:${normalizedTxHash}`,
        );

        this.logger.log(
          `[InvestmentIndexer] Confirmed active investment intent ${activeIntent.id} | Shares Allocated | Tx: ${txHash}`,
        );
        return;
      }

      const timedOutIntent =
        existingInvestment &&
        existingInvestment.status === InvestmentStatus.FAILED
          ? existingInvestment
          : await manager
              .createQueryBuilder(Investment, 'inv')
              .setLock('pessimistic_write')
              .where('inv.investorId = :investorId', {
                investorId: investor.id,
              })
              .andWhere('inv.status = :status', {
                status: InvestmentStatus.FAILED,
              })
              .andWhere('(inv.txHash IS NULL OR LOWER(inv.txHash) = :txHash)', {
                txHash: normalizedTxHash,
              })
              .andWhere('inv.productId = :productId', { productId: product.id })
              .andWhere(
                '(inv.expectedVaultAddress IS NULL OR LOWER(inv.expectedVaultAddress) = LOWER(:vault))',
                { vault: treasuryAddress },
              )
              .orderBy('inv.createdAt', 'DESC')
              .getOne();

      if (timedOutIntent) {
        const allocatedUnits = Number(timedOutIntent.units || parsedUnits);
        const allocatedCost = Number(timedOutIntent.amount || totalCost);

        if (timedOutIntent.failedAt) {
          const reserved = await deductAvailableSharesIfNeeded(
            allocatedUnits,
            true,
          );
          if (!reserved) {
            return;
          }
        }

        timedOutIntent.txHash = normalizedTxHash;
        timedOutIntent.productId = timedOutIntent.productId || product.id;
        timedOutIntent.blockNumber = String(blockNumber);
        timedOutIntent.status = InvestmentStatus.CONFIRMED;
        timedOutIntent.confirmedAt = new Date();
        timedOutIntent.failureReason = `${timedOutIntent.failureReason ? `${timedOutIntent.failureReason} | ` : ''}Late on-chain tx ${txHash} confirmed after timeout`;
        await manager.save(Investment, timedOutIntent);

        await applyTrancheFundingAndOwnership(
          allocatedUnits,
          allocatedCost,
          `inv:${timedOutIntent.id}:${normalizedTxHash}`,
        );

        this.logger.log(
          `[InvestmentIndexer Late Settlement] Confirmed previously timed-out intent ${timedOutIntent.id} | Tx: ${txHash}`,
        );
        return;
      }

      await deductAvailableSharesIfNeeded(parsedUnits, false);

      const newInvestment = manager.create(Investment, {
        investor,
        asset: { id: asset.id } as Asset,
        product: { id: product.id } as InvestmentProduct,
        productId: product.id,
        amount: totalCost,
        units: parsedUnits,
        unitPriceAtPurchase: unitPrice,
        blockNumber: String(blockNumber),
        status: InvestmentStatus.CONFIRMED,
        confirmedAt: new Date(),
        txHash: normalizedTxHash,
      });

      const savedNew = await manager.save(Investment, newInvestment);
      await applyTrancheFundingAndOwnership(
        parsedUnits,
        totalCost,
        `inv:${savedNew.id}:${normalizedTxHash}`,
      );

      this.logger.warn(
        `[InvestmentIndexer Self-Healed] Synced unattributed token release for wallet ${recipientWallet} | Tx: ${txHash} | Block: ${blockNumber}`,
      );
    });
  }
}
