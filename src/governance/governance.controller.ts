import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { GovernanceService } from './governance.service';
import { Repository, IsNull } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { Asset } from '../asset/asset.entity';
import { GovernanceProposal } from './governance.entity';

@Controller('governance')
export class GovernanceController {
  constructor(
    private readonly governanceService: GovernanceService,
    @InjectRepository(Asset)
    private readonly assetRepository: Repository<Asset>,
    @InjectRepository(GovernanceProposal)
    private readonly proposalRepository: Repository<GovernanceProposal>,
  ) {}

  @Get(':assetId/proposals')
  async getProposals(
    @Param('assetId') assetId: string,
    @Query('productId') productId?: string,
  ) {
    if (!productId) {
      return this.proposalRepository.find({
        where: { asset: { id: assetId } },
        relations: ['product'],
        order: { createdAt: 'DESC' },
      });
    }

    const scoped = await this.proposalRepository.find({
      where: { asset: { id: assetId }, productId },
      relations: ['product'],
      order: { createdAt: 'DESC' },
    });

    if (scoped.length > 0) {
      return scoped;
    }

    // Fallback to legacy/unassigned proposals on the asset when none are tied to this tranche
    return this.proposalRepository.find({
      where: { asset: { id: assetId }, productId: IsNull() },
      relations: ['product'],
      order: { createdAt: 'DESC' },
    });
  }

  @Post(':assetId/propose')
  async propose(
    @Param('assetId') assetId: string,
    @Body('desc') desc: string,
    @Body('duration') duration: number,
    @Body('productId') productId?: string,
  ) {
    if (!desc || !duration) {
      throw new BadRequestException('Description and duration are required.');
    }
    return this.governanceService.proposeAction(
      assetId,
      desc,
      duration,
      productId,
    );
  }

  @Post(':assetId/execute/:proposalId')
  async execute(
    @Param('assetId') assetId: string,
    @Param('proposalId') proposalId: number,
    @Body('productId') productId?: string,
    @Query('productId') queryProductId?: string,
  ) {
    return this.governanceService.executeProposal(
      assetId,
      proposalId,
      productId || queryProductId,
    );
  }

  @Post(':assetId/liquidate')
  async liquidate(
    @Param('assetId') assetId: string,
    @Body('productId') productId?: string,
    @Query('productId') queryProductId?: string,
  ) {
    const targetProductId = productId || queryProductId;
    const asset = await this.assetRepository.findOne({
      where: { id: assetId },
      relations: ['products'],
    });

    const products = asset?.products || [];
    const selectedProduct = targetProductId
      ? products.find((p) => String(p.id) === String(targetProductId))
      : [...products]
          .filter((p) => Boolean(p.governanceAddress))
          .sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          )[0];

    const governanceAddress = selectedProduct?.governanceAddress;

    if (!asset || !governanceAddress) {
      throw new NotFoundException(
        'Asset not found or governance address not deployed.',
      );
    }

    return this.governanceService.triggerLiquidation(
      assetId,
      governanceAddress,
      selectedProduct?.id ?? targetProductId ?? null,
    );
  }
}
