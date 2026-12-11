import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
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

  /**
   * Processes token release / transfer events from Treasury Vaults or Asset tokens.
   */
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
      this.logger.warn(
        `⚠️ Ignoring indexer event with invalid txHash: ${txHash}`,
      );
      return;
    }

    await this.dataSource.transaction(async (manager: EntityManager) => {
      // 1. Idempotency guard: check if this specific txHash was already recorded
      const existingInvestment = await manager
        .createQueryBuilder(Investment, 'inv')
        .setLock('pessimistic_write')
        .where('LOWER(inv.txHash) = :txHash', { txHash: normalizedTxHash })
        .getOne();

      if (existingInvestment) {
        if (existingInvestment.status === InvestmentStatus.CONFIRMED) {
          this.logger.warn(
            `⚠️ Transaction ${txHash} already confirmed. Skipping duplicate asset/share mutation.`,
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
          existingInvestment.confirmedAt =
            existingInvestment.confirmedAt || new Date();
          await manager.save(Investment, existingInvestment);
          this.logger.warn(
            `⚠️ Transaction ${txHash} already recorded on active investment ${existingInvestment.id}; marked CONFIRMED.`,
          );
          return;
        }
      }

      // 2. Resolve Investor Profile (case-insensitive wallet match)
      const investor = await manager
        .createQueryBuilder(InvestorProfile, 'investor')
        .innerJoinAndSelect('investor.user', 'user')
        .where('LOWER(user.walletAddress) = LOWER(:wallet)', {
          wallet: recipientWallet,
        })
        .getOne();

      if (!investor) {
        this.logger.error(
          `❌ Investor profile not found for wallet: ${recipientWallet}`,
        );
        return;
      }

      // 3. Resolve InvestmentProduct & underlying Asset using tokenAddress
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
          `❌ InvestmentProduct or Asset not found in DB for token address: ${tokenAddress}`,
        );
        return;
      }

      const token = await manager
        .createQueryBuilder(AssetToken, 'token')
        .setLock('pessimistic_write')
        .where('token.productId = :productId', { productId: product.id })
        .getOne();

      const parsedUnits = Number(amountUnits);
      if (!Number.isFinite(parsedUnits) || parsedUnits <= 0) {
        this.logger.error(
          `❌ Invalid amountUnits "${amountUnits}" in event for tx ${txHash}`,
        );
        return;
      }

      const unitPrice = Number(token?.sharePrice || product.unitPrice || 0);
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
            `❌ Late tx ${txHash} arrived after timeout, but only ${currentAvailable} of ${unitsToDeduct} shares remain available on token ${token.id}. Manual reconciliation required.`,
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
        );
      };

      // 4A. Check for an active (PENDING or PROCESSING) investment intent without another txHash
      const activeIntent = await manager
        .createQueryBuilder(Investment, 'inv')
        .setLock('pessimistic_write')
        .where('inv.investorId = :investorId', { investorId: investor.id })
        .andWhere('inv.status IN (:...statuses)', {
          statuses: [InvestmentStatus.PENDING, InvestmentStatus.PROCESSING],
        })
        .andWhere('inv.txHash IS NULL')
        .andWhere(
          '(LOWER(inv.expectedVaultAddress) = LOWER(:vault) OR inv.productId = :productId)',
          {
            vault: treasuryAddress,
            productId: product.id,
          },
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
        activeIntent.confirmedAt = new Date();
        await manager.save(Investment, activeIntent);

        await applyTrancheFundingAndOwnership(allocatedUnits, allocatedCost);

        this.logger.log(
          `✅ [InvestmentIndexer] Confirmed active investment intent ${activeIntent.id} | Shares Allocated | Tx: ${txHash}`,
        );
        return;
      }

      // 4B. Check if a previously timed-out / FAILED intent settled late on-chain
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
              .andWhere(
                '(LOWER(inv.expectedVaultAddress) = LOWER(:vault) OR inv.productId = :productId)',
                {
                  vault: treasuryAddress,
                  productId: product.id,
                },
              )
              .orderBy('inv.createdAt', 'DESC')
              .getOne();

      if (timedOutIntent) {
        const allocatedUnits = Number(timedOutIntent.units || parsedUnits);
        const allocatedCost = Number(timedOutIntent.amount || totalCost);

        const reserved = await deductAvailableSharesIfNeeded(
          allocatedUnits,
          true,
        );
        if (!reserved) {
          return;
        }

        timedOutIntent.txHash = normalizedTxHash;
        timedOutIntent.productId = timedOutIntent.productId || product.id;
        timedOutIntent.blockNumber = String(blockNumber);
        timedOutIntent.status = InvestmentStatus.CONFIRMED;
        timedOutIntent.confirmedAt = new Date();
        timedOutIntent.failureReason = `${timedOutIntent.failureReason ? `${timedOutIntent.failureReason} | ` : ''}Late on-chain tx ${txHash} confirmed after timeout`;
        await manager.save(Investment, timedOutIntent);

        await applyTrancheFundingAndOwnership(allocatedUnits, allocatedCost);

        this.logger.log(
          `✅ [InvestmentIndexer Late Settlement] Confirmed previously timed-out intent ${timedOutIntent.id} | Tx: ${txHash}`,
        );
        return;
      }

      // 5. Self-Healing Path: No prior intent found; reserve shares once and record confirmed investment
      await deductAvailableSharesIfNeeded(parsedUnits, false);
      await applyTrancheFundingAndOwnership(parsedUnits, totalCost);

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

      await manager.save(Investment, newInvestment);

      this.logger.log(
        `✅ [InvestmentIndexer Self-Healed] Synced token release for wallet ${recipientWallet} | Tx: ${txHash} | Block: ${blockNumber}`,
      );
    });
  }
}
