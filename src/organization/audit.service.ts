import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OrganizationAuditLog } from './entities/audit-log.entity';

export interface RecordAuditInput {
  organizationId: string;
  actorUserId: string;
  actorOrgRole?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown> | null;
}

@Injectable()
export class OrganizationAuditService {
  private readonly logger = new Logger(OrganizationAuditService.name);

  constructor(
    @InjectRepository(OrganizationAuditLog)
    private readonly auditRepo: Repository<OrganizationAuditLog>,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async record(input: RecordAuditInput): Promise<void> {
    try {
      const entry = this.auditRepo.create({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        actorOrgRole: input.actorOrgRole ?? null,
        action: input.action,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        metadata: input.metadata ?? null,
      });
      await this.auditRepo.save(entry);
    } catch (err: unknown) {
      this.logger.error(
        `Failed to write audit log [${input.action}] for org ${input.organizationId}: ${this.formatError(err)}`,
      );
    }
  }

  async listByOrganization(
    organizationId: string,
    limit = 100,
  ): Promise<OrganizationAuditLog[]> {
    return this.auditRepo.find({
      where: { organizationId },
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 250),
    });
  }
}
