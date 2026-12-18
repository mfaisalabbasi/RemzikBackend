import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { LedgerService } from '../ledger/ledger.service';
import { LedgerSource } from '../ledger/enums/ledger-source.enum';
import { LedgerType } from '../ledger/enums/ledger-type.enum';
import { WalletResponseDto } from './dto/wallet-response.dto';
import { Repository, EntityManager } from 'typeorm';
import { Wallet } from './wallet.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly ledgerService: LedgerService,
    @InjectRepository(Wallet)
    private readonly walletRepo: Repository<Wallet>,
    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private assertPositiveAmount(amount: number): number {
    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new BadRequestException('Amount must be a positive number.');
    }
    return numeric;
  }

  private getRepo(manager?: EntityManager): Repository<Wallet> {
    return manager ? manager.getRepository(Wallet) : this.walletRepo;
  }

  async getWallet(userId: string): Promise<WalletResponseDto> {
    const wallet = await this.getOrCreateWallet(userId);

    return {
      availableBalance: Number(wallet.availableBalance),
      lockedBalance: Number(wallet.lockedBalance),
      pendingPayout: Number(wallet.pendingBalance || 0),
      totalEarned: Number(wallet.totalEarned),
      balance: Number(wallet.availableBalance) + Number(wallet.lockedBalance),
    };
  }

  async getBalance(userId: string): Promise<number> {
    const wallet = await this.getOrCreateWallet(userId);
    return Number(wallet.availableBalance);
  }

  async topUpDummy(userId: string, amount: number, manager?: EntityManager) {
    const numericAmount = this.assertPositiveAmount(amount);

    const work = async (em: EntityManager) => {
      await this.creditAvailable(userId, numericAmount, em);
      return this.ledgerService.createEntry(
        userId,
        numericAmount,
        LedgerType.CREDIT,
        LedgerSource.WALLET_DEPOSIT,
        'Demo Funds Top-up',
        em,
      );
    };

    const res = manager
      ? await work(manager)
      : await this.walletRepo.manager.transaction(work);

    try {
      await this.notificationOrchestrator.buildAndSave(userId, 'wallet.topup', {
        title: 'Wallet Funded',
        message: `Your wallet has been topped up with SAR ${numericAmount.toLocaleString()}.`,
        amount: numericAmount,
        timestamp: new Date(),
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send wallet top-up notification: ${this.formatError(err)}`,
      );
    }

    return res;
  }

  async getOrCreateWallet(
    userId: string,
    manager?: EntityManager,
  ): Promise<Wallet> {
    const repo = this.getRepo(manager);

    let wallet: Wallet | null = null;
    if (manager) {
      wallet = await repo
        .createQueryBuilder('wallet')
        .setLock('pessimistic_write')
        .where('wallet.userId = :userId', { userId })
        .getOne();
    } else {
      wallet = await repo.findOne({ where: { userId } });
    }

    if (!wallet) {
      const created = repo.create({
        userId,
        availableBalance: 0,
        lockedBalance: 0,
        pendingBalance: 0,
        totalEarned: 0,
      });
      await repo.save(created);

      if (manager) {
        wallet = await repo
          .createQueryBuilder('wallet')
          .setLock('pessimistic_write')
          .where('wallet.userId = :userId', { userId })
          .getOne();
      } else {
        wallet = created;
      }
    }

    if (!wallet) {
      throw new NotFoundException(
        `Failed to create or retrieve wallet for user ${userId}`,
      );
    }

    return wallet;
  }

  async creditAvailable(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({
        availableBalance: () => `availableBalance + ${numericAmount}`,
      })
      .where('userId = :userId', { userId })
      .execute();
  }

  async debitAvailable(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    const wallet = await this.getOrCreateWallet(userId, manager);

    if (Number(wallet.availableBalance) < numericAmount) {
      throw new BadRequestException(
        'Insufficient available balance for this transaction',
      );
    }

    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({ availableBalance: () => `availableBalance - ${numericAmount}` })
      .where('userId = :userId', { userId })
      .execute();
  }

  async creditEarned(
    userId: string,
    amount: number,
    source: LedgerSource,
    note?: string,
    manager?: EntityManager,
  ) {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({
        availableBalance: () => `availableBalance + ${numericAmount}`,
        totalEarned: () => `totalEarned + ${numericAmount}`,
      })
      .where('userId = :userId', { userId })
      .execute();

    return this.ledgerService.createEntry(
      userId,
      numericAmount,
      LedgerType.CREDIT,
      source,
      note,
      manager,
    );
  }

  async lockFunds(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    await this.debitAvailable(userId, numericAmount, manager);

    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({ lockedBalance: () => `lockedBalance + ${numericAmount}` })
      .where('userId = :userId', { userId })
      .execute();
  }

  async unlockFunds(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({
        lockedBalance: () => `lockedBalance - ${numericAmount}`,
        availableBalance: () => `availableBalance + ${numericAmount}`,
      })
      .where('userId = :userId', { userId })
      .execute();
  }

  async debitLocked(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    const wallet = await this.getOrCreateWallet(userId, manager);
    const currentLocked = Number(wallet.pendingBalance || 0);

    if (currentLocked < numericAmount) {
      throw new BadRequestException(
        'Insufficient pending/locked funds for this payout',
      );
    }

    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({ pendingBalance: () => `pendingBalance - ${numericAmount}` })
      .where('userId = :userId', { userId })
      .execute();
  }

  async requestPayout(
    userId: string,
    amount: number,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    await this.debitAvailable(userId, numericAmount, manager);

    await repo
      .createQueryBuilder()
      .update(Wallet)
      .set({ pendingBalance: () => `pendingBalance + ${numericAmount}` })
      .where('userId = :userId', { userId })
      .execute();

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        'wallet.payout_requested',
        {
          title: 'Payout Requested',
          message: `Your withdrawal request of SAR ${numericAmount.toLocaleString()} has been submitted.`,
          amount: numericAmount,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send payout request notification: ${this.formatError(err)}`,
      );
    }
  }

  async finalizePayout(
    userId: string,
    amount: number,
    success: boolean,
    manager?: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const repo = this.getRepo(manager);
    if (success) {
      await repo
        .createQueryBuilder()
        .update(Wallet)
        .set({ pendingBalance: () => `pendingBalance - ${numericAmount}` })
        .where('userId = :userId', { userId })
        .execute();
    } else {
      await repo
        .createQueryBuilder()
        .update(Wallet)
        .set({
          pendingBalance: () => `pendingBalance - ${numericAmount}`,
          availableBalance: () => `availableBalance + ${numericAmount}`,
        })
        .where('userId = :userId', { userId })
        .execute();
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        userId,
        success ? 'wallet.payout_completed' : 'wallet.payout_failed',
        {
          title: success ? 'Payout Completed' : 'Payout Failed',
          message: success
            ? `Your payout of SAR ${numericAmount.toLocaleString()} has been successfully processed.`
            : `Your payout of SAR ${numericAmount.toLocaleString()} failed and funds have been returned to your balance.`,
          amount: numericAmount,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send payout finalization notification: ${this.formatError(err)}`,
      );
    }
  }

  async getAvailableBalance(userId: string): Promise<number> {
    const wallet = await this.getOrCreateWallet(userId);
    return Number(wallet.availableBalance);
  }

  async credit(
    userId: string,
    amount: number,
    source: LedgerSource,
    note?: string,
    manager?: EntityManager,
  ) {
    const numericAmount = this.assertPositiveAmount(amount);
    await this.creditAvailable(userId, numericAmount, manager);
    return this.ledgerService.createEntry(
      userId,
      numericAmount,
      LedgerType.CREDIT,
      source,
      note,
      manager,
    );
  }

  async transfer(
    fromUserId: string,
    toUserId: string,
    amount: number,
    source: LedgerSource,
    note: string,
    manager: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    await this.debitAvailable(fromUserId, numericAmount, manager);
    await this.ledgerService.createEntry(
      fromUserId,
      numericAmount,
      LedgerType.DEBIT,
      source,
      note,
      manager,
    );

    await this.creditAvailable(toUserId, numericAmount, manager);
    await this.ledgerService.createEntry(
      toUserId,
      numericAmount,
      LedgerType.CREDIT,
      source,
      note,
      manager,
    );
  }

  async transferLockedToAvailable(
    buyerId: string,
    sellerId: string,
    amount: number,
    manager: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const buyerWallet = await this.getOrCreateWallet(buyerId, manager);
    if (Number(buyerWallet.lockedBalance) < numericAmount) {
      throw new BadRequestException('Insufficient escrowed funds for transfer');
    }

    await manager.decrement(
      Wallet,
      { userId: buyerId },
      'lockedBalance',
      numericAmount,
    );

    await manager.increment(
      Wallet,
      { userId: sellerId },
      'availableBalance',
      numericAmount,
    );
  }

  async refund(
    userId: string,
    amount: number,
    manager: EntityManager,
  ): Promise<void> {
    const numericAmount = this.assertPositiveAmount(amount);
    const wallet = await this.getOrCreateWallet(userId, manager);
    wallet.availableBalance = Number(wallet.availableBalance) + numericAmount;
    await manager.save(wallet);
  }
}
