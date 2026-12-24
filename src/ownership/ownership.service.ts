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
  ): Promise<void> {
    const repo = this.getRepo(manager);
    const resolvedProductId = productId ?? null;
    const numericShares = Number(shares);

    const ownership = await repo.findOne({
      where: this.buildOwnershipWhere(investor.id, asset.id, resolvedProductId),
    });

    if (ownership) {
      ownership.shares = Number(ownership.shares) + numericShares;
      ownership.units = Number(ownership.units) + numericShares;
      if (resolvedProductId && !ownership.productId) {
        ownership.productId = resolvedProductId;
      }
      await repo.save(ownership);
    } else {
      const newOwnership = repo.create({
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
      await repo.save(newOwnership);
    }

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
    const repo = this.getRepo(manager);
    const resolvedProductId = productId ?? null;
    const numericUnits = Number(units);

    let ownership = await repo.findOne({
      where: this.buildOwnershipWhere(investorId, assetId, resolvedProductId),
      relations: ['asset'],
    });

    // Only fall back to a legacy un-scoped row (productId IS NULL) if a tranche row wasn't found.
    if (!ownership && resolvedProductId) {
      ownership = await repo.findOne({
        where: { investorId, assetId, productId: IsNull() },
        relations: ['asset'],
      });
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
    await repo.save(ownership);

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
    const repo = this.getRepo(manager);
    const resolvedProductId = productId ?? null;
    const numericUnits = Number(units);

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

    const ownership = await repo.findOne({
      where: this.buildOwnershipWhere(
        investorProfile.id,
        assetId,
        resolvedProductId,
      ),
    });

    if (ownership) {
      ownership.units = Number(ownership.units) + numericUnits;
      if (resolvedProductId && !ownership.productId) {
        ownership.productId = resolvedProductId;
      }
      await repo.save(ownership);
    } else {
      const newOwnership = repo.create({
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
      await repo.save(newOwnership);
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
        where: { investorId: investor.id, assetId, productId },
      });
      return trancheOwnership?.units ? Number(trancheOwnership.units) : 0;
    }

    const rows = await this.ownershipRepo.find({
      where: { investorId: investor.id, assetId },
    });
    return rows.reduce((sum, r) => sum + Number(r.units || 0), 0);
  }
}
