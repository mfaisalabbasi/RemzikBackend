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

  private isTransientRpcError(message: string): boolean {
    return (
      message.includes('TRANSACTION_NOT_PROPAGATED') ||
      message.includes('TRANSACTION_NOT_MINED') ||
      message.toLowerCase().includes('timeout') ||
      message.toLowerCase().includes('network') ||
      message.toLowerCase().includes('server_error')
    );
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
      const claimed =
        await this.investmentService.claimInvestmentForProcessing(investmentId);

      if (!claimed) {
        const current = await this.investmentService.getById(investmentId);
        this.logger.warn(
          `[Queue] Investment ${investmentId} is ${current?.status ?? 'MISSING'}. Skipping duplicate processing.`,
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
          const latest = await this.investmentService.getById(investmentId);
          if (latest && latest.status !== InvestmentStatus.CONFIRMED) {
            await this.investmentService.handleInvestmentFailure(
              investmentId,
              message,
            );
          }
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
    const maxAttempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

    try {
      return await this.investmentService.verifyOnChainInvestment(
        investmentId,
        txHash,
      );
    } catch (error: unknown) {
      const message = this.formatError(error);
      const isTransient = this.isTransientRpcError(message);

      this.logger.warn(
        `[Queue] verify-onchain-investment ${investmentId} (tx=${txHash}, attempt ${job.attemptsMade + 1}/${maxAttempts}, transient=${isTransient}): ${message}`,
      );

      if (isFinalAttempt && !isTransient) {
        await this.investmentService.handleInvestmentFailure(
          investmentId,
          `On-chain verification failed: ${message}`,
        );
      }

      throw error;
    }
  }

  @Process('expire-stale-intents')
  async expireStaleIntents(job: Job<{ maxAgeMinutes?: number }>) {
    const expiredCount =
      await this.investmentService.expireStalePendingInvestments(
        job.data?.maxAgeMinutes,
      );

    if (expiredCount > 0) {
      this.logger.log(
        `[Queue] Expired ${expiredCount} stale ON_CHAIN PENDING intent(s) and restored reserved shares.`,
      );
    }

    return { expiredCount };
  }
}
