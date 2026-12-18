import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, DataSource } from 'typeorm';
import { Escrow } from './escrow.entity';
import { EscrowStatus } from './enums/escrow-status.enum';
import { WalletService } from 'src/wallet/wallet.service';
import { LedgerService } from 'src/ledger/ledger.service';
import { LedgerType } from 'src/ledger/enums/ledger-type.enum';
import { LedgerSource } from 'src/ledger/enums/ledger-source.enum';
import { AuditService } from 'src/audit/audit.service';
import { AdminAction } from 'src/audit/enums/audit-action.enum';

export interface CreateEscrowInput {
  tradeId: string;
  buyerId: string;
  sellerId: string;
  amount: number;
  lockDays?: number;
}

@Injectable()
export class EscrowService {
  constructor(
    @InjectRepository(Escrow)
    private readonly escrowRepo: Repository<Escrow>,
    private readonly walletService: WalletService,
    private readonly ledgerService: LedgerService,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  async createEscrow(
    data: CreateEscrowInput,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const work = async (em: EntityManager): Promise<Escrow> => {
      const releaseAt = new Date();
      releaseAt.setDate(releaseAt.getDate() + (data.lockDays || 1));

      const escrow = em.create(Escrow, {
        ...data,
        releaseAt,
        status: EscrowStatus.LOCKED,
      });

      await this.walletService.lockFunds(data.buyerId, data.amount, em);

      await this.ledgerService.record(
        {
          userId: data.buyerId,
          amount: -data.amount,
          type: LedgerType.ESCROW_LOCK,
          source: LedgerSource.SECONDARY_MARKET_TRADE,
          reference: data.tradeId,
          description: `Funds locked for secondary trade ${data.tradeId}`,
        },
        em,
      );

      const saved = await em.save(escrow);

      await this.auditService.log(
        {
          adminId: data.buyerId,
          targetId: saved.id,
          action: AdminAction.ESCROW_LOCKED,
          reason: `Trade ${data.tradeId} initiated. Funds frozen.`,
        },
        em,
      );

      return saved;
    };

    return manager ? work(manager) : this.dataSource.transaction(work);
  }

  async releaseEscrow(
    escrowId: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const work = async (em: EntityManager): Promise<Escrow> => {
      const repo = em.getRepository(Escrow);
      const escrow = await repo.findOne({ where: { id: escrowId } });

      if (!escrow) throw new NotFoundException('Escrow not found');
      if (escrow.status !== EscrowStatus.LOCKED) {
        throw new BadRequestException(`Cannot release from ${escrow.status}`);
      }

      escrow.status = EscrowStatus.RELEASED;
      await em.save(escrow);

      await this.walletService.transferLockedToAvailable(
        escrow.buyerId,
        escrow.sellerId,
        escrow.amount,
        em,
      );

      await this.ledgerService.record(
        {
          userId: escrow.sellerId,
          amount: escrow.amount,
          type: LedgerType.ESCROW_RELEASE,
          reference: escrow.tradeId,
          source: LedgerSource.SECONDARY_MARKET_TRADE,
          description: 'Funds received from escrow trade',
        },
        em,
      );

      await this.auditService.log(
        {
          adminId: 'SYSTEM',
          targetId: escrow.id,
          action: AdminAction.ESCROW_RELEASED,
          reason: `Escrow release completed for trade ${escrow.tradeId}`,
        },
        em,
      );

      return escrow;
    };

    return manager ? work(manager) : this.dataSource.transaction(work);
  }

  async disputeEscrow(
    tradeId: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const repo = manager ? manager.getRepository(Escrow) : this.escrowRepo;
    const escrow = await repo.findOne({ where: { tradeId } });

    if (!escrow) throw new NotFoundException('Escrow not found for trade');

    escrow.status = EscrowStatus.DISPUTED;
    return repo.save(escrow);
  }

  async getReadyToRelease(): Promise<Escrow[]> {
    return this.escrowRepo
      .createQueryBuilder('escrow')
      .where('escrow.status = :status', { status: EscrowStatus.LOCKED })
      .andWhere('escrow.releaseAt <= :now', { now: new Date() })
      .getMany();
  }

  async releaseEscrowByTradeId(
    tradeId: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const work = async (em: EntityManager): Promise<Escrow> => {
      const repo = em.getRepository(Escrow);
      const escrow = await repo.findOne({ where: { tradeId } });

      if (!escrow)
        throw new NotFoundException('Escrow record not found for this trade');

      if (
        ![EscrowStatus.LOCKED, EscrowStatus.DISPUTED].includes(escrow.status)
      ) {
        throw new BadRequestException(
          `Cannot release funds from ${escrow.status} state`,
        );
      }

      escrow.status = EscrowStatus.RELEASED;
      await em.save(escrow);

      await this.walletService.transferLockedToAvailable(
        escrow.buyerId,
        escrow.sellerId,
        escrow.amount,
        em,
      );

      await this.ledgerService.record(
        {
          userId: escrow.sellerId,
          amount: escrow.amount,
          type: LedgerType.ESCROW_RELEASE,
          reference: tradeId,
          source: LedgerSource.SECONDARY_MARKET_TRADE,
          description: `Dispute resolved: Funds released for trade ${tradeId}`,
        },
        em,
      );

      return escrow;
    };

    return manager ? work(manager) : this.dataSource.transaction(work);
  }

  async refundEscrowByTradeId(
    tradeId: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const work = async (em: EntityManager): Promise<Escrow> => {
      const repo = em.getRepository(Escrow);
      const escrow = await repo.findOne({ where: { tradeId } });

      if (!escrow) throw new NotFoundException('Escrow record not found');

      escrow.status = EscrowStatus.REFUNDED;
      await em.save(escrow);

      await this.walletService.unlockFunds(escrow.buyerId, escrow.amount, em);

      await this.ledgerService.record(
        {
          userId: escrow.buyerId,
          amount: escrow.amount,
          type: LedgerType.REFUND,
          reference: tradeId,
          source: LedgerSource.SECONDARY_MARKET_TRADE,
          description: `Dispute resolved: Funds refunded for trade ${tradeId}`,
        },
        em,
      );

      return escrow;
    };

    return manager ? work(manager) : this.dataSource.transaction(work);
  }

  async freezeEscrow(
    tradeId: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    const work = async (em: EntityManager): Promise<Escrow> => {
      const repo = em.getRepository(Escrow);
      const escrow = await repo.findOne({ where: { tradeId } });

      if (!escrow) throw new NotFoundException('Escrow record not found');

      escrow.status = EscrowStatus.FROZEN;

      await this.auditService.log(
        {
          adminId: 'SYSTEM_COMPLIANCE',
          targetId: escrow.id,
          action: AdminAction.ESCROW_LOCKED,
          reason: `Regulatory freeze applied to trade ${tradeId}`,
        },
        em,
      );

      return repo.save(escrow);
    };

    return manager ? work(manager) : this.dataSource.transaction(work);
  }
}
