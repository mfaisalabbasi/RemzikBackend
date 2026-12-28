import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository, IsNull, FindOptionsWhere } from 'typeorm';
import { Ownership } from './ownership.entity';
import { InvestorProfile } from '../investor/investor.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

@Injectable()
export class OwnershipService {
  private readonly logger = new Logger(OwnershipService.name);

  constructor(
    @InjectRepository(Ownership)
    private readonly ownershipRepo: Repository<Ownership>,

    @InjectRepository(InvestorProfile)
    private readonly investorRepo: Repository<InvestorProfile>,

    private readonly notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private getRepo(manager?: EntityManager): Repository<Ownership> {
    return manager ? manager.getRepository(Ownership) : this.ownershipRepo;
  }

  private buildOwnershipWhere(
    investorId: string,
    assetId: string,
    productId?: string | null,
  ): FindOptionsWhere<Ownership> {
    if (productId) {
      return { investorId, assetId, productId };
    }
    if (productId === null) {
      return { investorId, assetId, productId: IsNull() };
    }
    return { investorId, assetId };
  }

  private async findOwnershipForUpdate(
    repo: Repository<Ownership>,
    investorId: string,
    assetId: string,
    productId: string | null,
    lockMode: boolean,
  ): Promise<Ownership | null> {
    const qb = repo.createQueryBuilder('ownership');
    if (lockMode) {
      qb.setLock('pessimistic_write');
    }

    qb.where('ownership.investorId = :investorId', { investorId }).andWhere(
      'ownership.assetId = :assetId',
      { assetId },
    );

    if (productId) {
      qb.andWhere('ownership.productId = :productId', { productId });
    } else {
      qb.andWhere('ownership.productId IS NULL');
    }

    return qb.getOne();
  }

  async getInvestorByUserId(userId: string): Promise<InvestorProfile> {
    const investor = await this.investorRepo.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });

    if (!investor) {
      throw new BadRequestException('Investor profile not found!');
    }

    return investor;
  }

  async addShares(
    investor: InvestorProfile,
    asset: Asset,
    shares: number,
    manager?: EntityManager,
    productId?: string | null,
    settlementRef?: string,
  ): Promise<void> {
    const resolvedProductId = productId ?? null;
    const numericShares = Number(shares);

    if (!Number.isFinite(numericShares) || numericShares <= 0) {
      throw new BadRequestException('Invalid shares amount.');
    }

    const executeMutation = async (txManager: EntityManager) => {
      if (settlementRef) {
        const inserted = await txManager
          .createQueryBuilder()
          .insert()
          .into('settlement_effects')
          .values({
            effectKey: `ownership:${settlementRef}`,
          })
          .orIgnore()
          .execute();

        if (inserted.identifiers.length === 0) {
          this.logger.warn(
            `Skipping duplicate ownership allocation for ref=${settlementRef}`,
          );
          return false;
        }
      }

      const txRepo = txManager.getRepository(Ownership);
      const ownership = await this.findOwnershipForUpdate(
        txRepo,
        investor.id,
        asset.id,
        resolvedProductId,
        true,
      );

      if (ownership) {
        ownership.shares = Number(ownership.shares) + numericShares;
        ownership.units = Number(ownership.units) + numericShares;
        if (resolvedProductId && !ownership.productId) {
          ownership.productId = resolvedProductId;
        }
        await txRepo.save(ownership);
      } else {
        const newOwnership = txRepo.create({
          investor,
          investorId: investor.id,
          asset,
          assetId: asset.id,
          product: resolvedProductId
            ? ({ id: resolvedProductId } as InvestmentProduct)
            : null,
          productId: resolvedProductId,
          shares: numericShares,
          units: numericShares,
        });
        await txRepo.save(newOwnership);
      }
      return true;
    };

    const applied = manager
      ? await executeMutation(manager)
      : await this.ownershipRepo.manager.transaction(executeMutation);

    if (!applied) return;

    try {
      const activeManager = manager || this.ownershipRepo.manager;
      const investorProfile = await activeManager.findOne(InvestorProfile, {
        where: { id: investor.id },
        relations: ['user'],
      });

      if (investorProfile?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          investorProfile.user.id,
          'ownership.shares_added',
          {
            title: 'Shares Allocated',
            message: `${shares} shares have been added to your portfolio for asset "${asset.title || asset.id}".`,
            assetId: asset.id,
            productId: resolvedProductId,
            shares,
            timestamp: new Date(),
          },
        );
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send shares allocation notification: ${this.formatError(err)}`,
      );
    }
  }

  async removeUnits(
    investorId: string,
    assetId: string,
    units: number,
    manager?: EntityManager,
    productId?: string | null,
  ): Promise<void> {
    const resolvedProductId = productId ?? null;
    const numericUnits = Number(units);

    if (!Number.isFinite(numericUnits) || numericUnits <= 0) {
      throw new BadRequestException('Invalid units amount.');
    }

    const executeMutation = async (txManager: EntityManager) => {
      const txRepo = txManager.getRepository(Ownership);
      let ownership = await this.findOwnershipForUpdate(
        txRepo,
        investorId,
        assetId,
        resolvedProductId,
        true,
      );

      if (!ownership && resolvedProductId) {
        ownership = await this.findOwnershipForUpdate(
          txRepo,
          investorId,
          assetId,
          null,
          true,
        );
      }

      if (!ownership) {
        throw new BadRequestException(
          `Ownership record not found for Investor: ${investorId}`,
        );
      }

      if (Number(ownership.units) < numericUnits) {
        throw new BadRequestException('Insufficient units to remove');
      }

      ownership.units = Number(ownership.units) - numericUnits;
      await txRepo.save(ownership);
    };

    if (manager) {
      await executeMutation(manager);
    } else {
      await this.ownershipRepo.manager.transaction(executeMutation);
    }

    try {
      const activeManager = manager || this.ownershipRepo.manager;
      const investorProfile = await activeManager.findOne(InvestorProfile, {
        where: { id: investorId },
        relations: ['user'],
      });

      if (investorProfile?.user?.id) {
        await this.notificationOrchestrator.buildAndSave(
          investorProfile.user.id,
          'ownership.units_removed',
          {
            title: 'Units Sold / Transferred',
            message: `${units} units have been deducted from your portfolio.`,
            assetId,
            productId: resolvedProductId,
            units,
            timestamp: new Date(),
          },
        );
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send units removal notification: ${this.formatError(err)}`,
      );
    }
  }

  async addUnits(
    investor: InvestorProfile | string,
    assetId: string,
    units: number,
    manager?: EntityManager,
    productId?: string | null,
  ): Promise<void> {
    const resolvedProductId = productId ?? null;
    const numericUnits = Number(units);

    if (!Number.isFinite(numericUnits) || numericUnits <= 0) {
      throw new BadRequestException('Invalid units amount.');
    }

    const investorProfile =
      typeof investor === 'string'
        ? await this.getInvestorByUserId(investor)
        : (await (manager || this.ownershipRepo.manager).findOne(
            InvestorProfile,
            {
              where: { id: investor.id },
              relations: ['user'],
            },
          )) || investor;

    const executeMutation = async (txManager: EntityManager) => {
      const txRepo = txManager.getRepository(Ownership);
      const ownership = await this.findOwnershipForUpdate(
        txRepo,
        investorProfile.id,
        assetId,
        resolvedProductId,
        true,
      );

      if (ownership) {
        ownership.units = Number(ownership.units) + numericUnits;
        if (resolvedProductId && !ownership.productId) {
          ownership.productId = resolvedProductId;
        }
        await txRepo.save(ownership);
      } else {
        const newOwnership = txRepo.create({
          investor: investorProfile,
          investorId: investorProfile.id,
          asset: { id: assetId } as Asset,
          assetId,
          product: resolvedProductId
            ? ({ id: resolvedProductId } as InvestmentProduct)
            : null,
          productId: resolvedProductId,
          shares: numericUnits,
          units: numericUnits,
        });
        await txRepo.save(newOwnership);
      }
    };

    if (manager) {
      await executeMutation(manager);
    } else {
      await this.ownershipRepo.manager.transaction(executeMutation);
    }

    try {
      const userId =
        investorProfile.user?.id ||
        (typeof investor === 'string' ? investor : null);
      if (userId) {
        await this.notificationOrchestrator.buildAndSave(
          userId,
          'ownership.units_added',
          {
            title: 'Units Acquired',
            message: `${units} units have been successfully added to your portfolio.`,
            assetId,
            productId: resolvedProductId,
            units,
            timestamp: new Date(),
          },
        );
      }
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send units addition notification: ${this.formatError(err)}`,
      );
    }
  }

  async getUserUnitsForProduct(
    userId: string,
    assetId: string,
    productId: string,
  ): Promise<number> {
    return this.getUserUnitsForAsset(userId, assetId, productId);
  }

  async getUserUnitsForAsset(
    userId: string,
    assetId: string,
    productId?: string | null,
  ): Promise<number> {
    const investor = await this.getInvestorByUserId(userId);

    if (productId) {
      const trancheOwnership = await this.ownershipRepo.findOne({
        where: this.buildOwnershipWhere(investor.id, assetId, productId),
      });
      return trancheOwnership?.units ? Number(trancheOwnership.units) : 0;
    }

    const rows = await this.ownershipRepo.find({
      where: { investorId: investor.id, assetId },
    });
    return rows.reduce((sum, r) => sum + Number(r.units || 0), 0);
  }
}
