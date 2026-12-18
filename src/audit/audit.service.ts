import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, EntityManager, FindOptionsWhere } from 'typeorm';
import { AuditLog } from './audit.entity';
import { AdminAction } from './enums/audit-action.enum';

@Injectable()
export class AuditService {
  constructor(
    @InjectRepository(AuditLog)
    private readonly auditRepo: Repository<AuditLog>,
  ) {}

  async log(
    data: {
      adminId: string;
      targetId: string;
      action: AdminAction;
      reason?: string;
      txHash?: string;
    },
    manager?: EntityManager,
  ): Promise<AuditLog> {
    const repo = manager ? manager.getRepository(AuditLog) : this.auditRepo;
    const entry = repo.create(data);
    return repo.save(entry);
  }

  async findRecent(): Promise<AuditLog[]> {
    return this.auditRepo.find({
      order: { createdAt: 'DESC' },
      take: 5,
    });
  }

  async findAll(action?: AdminAction): Promise<AuditLog[]> {
    return this.auditRepo.find({
      ...(action ? { where: { action } } : {}),
      order: { createdAt: 'DESC' },
    });
  }

  async findLatest(
    where?: FindOptionsWhere<AuditLog>,
  ): Promise<AuditLog | null> {
    const [latest] = await this.auditRepo.find({
      ...(where ? { where } : {}),
      order: { createdAt: 'DESC' },
      take: 1,
    });
    return latest ?? null;
  }

  async findByTarget(targetId: string): Promise<AuditLog[]> {
    return this.auditRepo.find({
      where: { targetId },
      order: { createdAt: 'DESC' },
    });
  }
}
