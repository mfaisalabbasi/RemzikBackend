import { Processor, Process } from '@nestjs/bull';
import type { Job } from 'bull';
import { Logger } from '@nestjs/common';

import { InvestmentService } from './investment.service';
import { InvestmentStatus } from './enums/investment-status.enum';

@Processor('investment-queue')
export class InvestmentProcessor {
  private readonly logger = new Logger(InvestmentProcessor.name);

  constructor(private readonly investmentService: InvestmentService) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  @Process('process-investment')
  async handleInvestment(job: Job<{ investmentId: string }>): Promise<void> {
    const { investmentId } = job.data;
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

    this.logger.log(
      `[Queue] Processing Hybrid investment ${investmentId} (attempt ${job.attemptsMade + 1}/${maxAttempts})`,
    );

    try {
      const investment = await this.investmentService.getById(investmentId);

      if (!investment) {
        throw new Error(`Investment ${investmentId} not found.`);
      }

      if (investment.status === InvestmentStatus.CONFIRMED) {
        this.logger.warn(
          `[Queue] Investment ${investmentId} already confirmed. Skipping.`,
        );
        return;
      }

      if (investment.status === InvestmentStatus.FAILED) {
        this.logger.warn(
          `[Queue] Investment ${investmentId} is already FAILED. Skipping.`,
        );
        return;
      }

      const txHash =
        await this.investmentService.executeBlockchainTransfer(investmentId);

      if (!txHash) {
        throw new Error(
          `Blockchain ownership transfer returned no transaction hash for investment ${investmentId}.`,
        );
      }

      await this.investmentService.finalizeTokenization(investmentId, txHash);

      this.logger.log(
        `[Queue] Successfully finalized hybrid investment ${investmentId}. txHash=${txHash}`,
      );
    } catch (error: unknown) {
      const message =
        this.formatError(error) || 'Unknown investment processing error';
      const stack = error instanceof Error ? error.stack : undefined;

      this.logger.error(
        `[Queue] Failed processing ${investmentId} (attempt ${job.attemptsMade + 1}/${maxAttempts}): ${message}`,
        stack,
      );

      if (isFinalAttempt) {
        try {
          await this.investmentService.handleInvestmentFailure(
            investmentId,
            message,
          );
        } catch (failureError: unknown) {
          const failureStack =
            failureError instanceof Error ? failureError.stack : undefined;
          this.logger.error(
            `[Queue] Failed to mark investment ${investmentId} as failed: ${this.formatError(failureError)}`,
            failureStack,
          );
        }
      }

      throw error;
    }
  }

  @Process('verify-onchain-investment')
  async verifyOnChainInvestment(
    job: Job<{
      investmentId: string;
      txHash: string;
    }>,
  ) {
    const { investmentId, txHash } = job.data;

    return this.investmentService.verifyOnChainInvestment(investmentId, txHash);
  }

  @Process('expire-stale-intents')
  async expireStaleIntents(job: Job<{ maxAgeMinutes?: number }>) {
    const expiredCount =
      await this.investmentService.expireStalePendingInvestments(
        job.data?.maxAgeMinutes,
      );

    if (expiredCount > 0) {
      this.logger.log(
        `[Queue] Expired ${expiredCount} stale PENDING investment(s) and restored reserved shares.`,
      );
    }

    return { expiredCount };
  }
}
