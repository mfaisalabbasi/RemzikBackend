// trade-lock.service.ts
import { Injectable } from '@nestjs/common';

@Injectable()
export class TradeLockService {
  private readonly lockedTrades = new Set<string>();

  lock(tradeId: string): boolean {
    if (this.lockedTrades.has(tradeId)) return false;
    this.lockedTrades.add(tradeId);
    return true;
  }

  unlock(tradeId: string): void {
    this.lockedTrades.delete(tradeId);
  }

  async runWithLock<T>(
    tradeId: string,
    fn: () => Promise<T>,
    onBusy?: () => never,
  ): Promise<T> {
    if (!this.lock(tradeId)) {
      if (onBusy) onBusy();
      throw new Error(`Trade ${tradeId} is already locked.`);
    }
    try {
      return await fn();
    } finally {
      this.unlock(tradeId);
    }
  }
}
