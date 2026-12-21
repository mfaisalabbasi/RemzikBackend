import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Distribution } from '../../../distribution/distribution.entity';
import { PayoutStatus } from '../../../distribution/enums/payout-status.enum';
import { ethers } from 'ethers';

@Injectable()
export class YieldHandler {
  private readonly logger = new Logger(YieldHandler.name);

  constructor(private readonly dataSource: DataSource) {}

  private safeDecodeBatchId(rawBatchId: string): string {
    try {
      if (
        rawBatchId &&
        rawBatchId.startsWith('0x') &&
        rawBatchId.length === 66
      ) {
        return ethers.decodeBytes32String(rawBatchId).replace(/\u0000/g, '');
      }
    } catch {
      // Fallback if already a plain string or keccak256 hash
    }
    return rawBatchId;
  }

  private normalizeTxHash(txHash?: string): string | null {
    const trimmed = txHash?.trim().toLowerCase();
    if (!trimmed || !ethers.isHexString(trimmed, 32)) {
      return null;
    }
    return trimmed;
  }

  async handleYieldRecorded(data: {
    batchId: string;
    propertyAddress: string;
    totalNetYield: string;
    txHash: string;
  }) {
    const cleanBatchId = this.safeDecodeBatchId(data.batchId);
    const normalizedTxHash = this.normalizeTxHash(data.txHash);
    this.logger.log(
      `[Index] YieldRecorded on-chain: Batch=${cleanBatchId}, Property=${data.propertyAddress}, Yield=${data.totalNetYield}, Tx: ${normalizedTxHash ?? data.txHash}`,
    );

    await this.dataSource.transaction(async (manager) => {
      const distributions = await manager
        .getRepository(Distribution)
        .createQueryBuilder('dist')
        .setLock('pessimistic_write')
        .where('dist.batchId = :batchId', { batchId: cleanBatchId })
        .getMany();

      if (distributions.length === 0) {
        this.logger.warn(
          `YieldRecorded event received for batch ${cleanBatchId}, but no matching distribution records found in DB.`,
        );
        return;
      }

      const pendingOffChainIds = distributions
        .filter(
          (dist) =>
            dist.distributionMode === 'OFF_CHAIN' &&
            dist.status !== PayoutStatus.PAID,
        )
        .map((dist) => dist.id);

      if (pendingOffChainIds.length === 0) {
        this.logger.log(
          `Batch ${cleanBatchId} off-chain rows already reconciled. Skipping duplicate execution.`,
        );
        return;
      }

      await manager
        .createQueryBuilder()
        .update(Distribution)
        .set({ status: PayoutStatus.PAID })
        .whereInIds(pendingOffChainIds)
        .execute();

      this.logger.log(
        `Successfully reconciled ${pendingOffChainIds.length} payout records for batch ${cleanBatchId} with on-chain tx: ${normalizedTxHash ?? data.txHash}`,
      );
    });
  }

  async handleYieldBatchMerkleRecorded(data: {
    batchId: string;
    propertyAddress: string;
    merkleRoot: string;
    totalAmount: string;
    txHash: string;
  }) {
    const cleanBatchId = this.safeDecodeBatchId(data.batchId);
    this.logger.log(
      `[Index] YieldBatchMerkleRecorded on-chain: Batch=${cleanBatchId}, Root=${data.merkleRoot}, Tx: ${data.txHash}`,
    );

    const onChainCount = await this.dataSource
      .getRepository(Distribution)
      .count({
        where: { batchId: cleanBatchId, distributionMode: 'ON_CHAIN' as never },
      });

    if (onChainCount === 0) {
      this.logger.warn(
        `YieldBatchMerkleRecorded event received for batch ${cleanBatchId}, but no matching ON_CHAIN distribution records found in DB.`,
      );
      return;
    }

    this.logger.log(
      `Merkle batch ${cleanBatchId} indexed and verified on-chain (${onChainCount} ON_CHAIN rows).`,
    );
  }

  async handleYieldClaimed(data: {
    batchId: string;
    account: string;
    amount: string;
    txHash: string;
  }) {
    const cleanBatchId = this.safeDecodeBatchId(data.batchId);
    const normalizedTxHash = this.normalizeTxHash(data.txHash);
    const normalizedAccount = data.account?.trim().toLowerCase();

    this.logger.log(
      `[Index] YieldClaimed on-chain: Batch=${cleanBatchId}, Account=${normalizedAccount}, Amount=${data.amount}, Tx: ${normalizedTxHash ?? data.txHash}`,
    );

    await this.dataSource.transaction(async (manager) => {
      if (normalizedTxHash) {
        const existingClaim = await manager.findOne(Distribution, {
          where: { claimTxHash: normalizedTxHash },
        });
        if (
          existingClaim &&
          !(
            existingClaim.batchId === cleanBatchId &&
            existingClaim.status === PayoutStatus.PAID
          )
        ) {
          this.logger.warn(
            `Claim txHash ${normalizedTxHash} already bound to distribution ${existingClaim.id} (batch=${existingClaim.batchId}). Skipping conflicting replay.`,
          );
          return;
        }
      }

      const target = await manager
        .getRepository(Distribution)
        .createQueryBuilder('dist')
        .select('dist.id', 'id')
        .innerJoin('dist.investor', 'investor')
        .innerJoin('investor.user', 'user')
        .where('dist.batchId = :batchId', { batchId: cleanBatchId })
        .andWhere('LOWER(user.walletAddress) = :account', {
          account: normalizedAccount,
        })
        .getRawOne<{ id: string }>();

      if (!target?.id) {
        this.logger.warn(
          `YieldClaimed event received for batch ${cleanBatchId} and account ${normalizedAccount}, but no matching distribution row found.`,
        );
        return;
      }

      const distribution = await manager
        .getRepository(Distribution)
        .createQueryBuilder('dist')
        .setLock('pessimistic_write')
        .where('dist.id = :id', { id: target.id })
        .getOne();

      if (!distribution) {
        return;
      }

      if (distribution.status === PayoutStatus.PAID) {
        if (
          normalizedTxHash &&
          distribution.claimTxHash &&
          distribution.claimTxHash.toLowerCase() !== normalizedTxHash
        ) {
          this.logger.warn(
            `Claim hash mismatch for distribution ${distribution.id}: existing=${distribution.claimTxHash}, incoming=${normalizedTxHash}. Ignoring.`,
          );
          return;
        }

        if (normalizedTxHash && !distribution.claimTxHash) {
          distribution.claimTxHash = normalizedTxHash;
          distribution.claimedAt = distribution.claimedAt ?? new Date();
          await manager.save(distribution);
        }

        this.logger.log(
          `Claim for account ${normalizedAccount} in batch ${cleanBatchId} is already marked as PAID. Skipping duplicate.`,
        );
        return;
      }

      distribution.status = PayoutStatus.PAID;
      distribution.claimedAt = distribution.claimedAt ?? new Date();
      if (normalizedTxHash) {
        distribution.claimTxHash = normalizedTxHash;
      }

      try {
        await manager.save(distribution);
      } catch (err: unknown) {
        const code =
          (err as { code?: string; driverError?: { code?: string } })?.code ||
          (err as { driverError?: { code?: string } })?.driverError?.code;
        if (code === '23505') {
          this.logger.warn(
            `Duplicate claimTxHash ${normalizedTxHash} rejected by unique index for batch ${cleanBatchId}.`,
          );
          return;
        }
        throw err;
      }

      this.logger.log(
        `Successfully marked on-chain claim as PAID for user ${normalizedAccount} in batch ${cleanBatchId} with tx: ${normalizedTxHash ?? data.txHash}`,
      );
    });
  }
}
