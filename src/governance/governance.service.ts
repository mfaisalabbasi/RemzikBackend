import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { GovernanceProposal } from './governance.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';
import { BlockchainService } from '../blockchain/blockchain.service';
import { ethers } from 'ethers';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';

@Injectable()
export class GovernanceService {
  private readonly logger = new Logger(GovernanceService.name);

  constructor(
    @InjectRepository(GovernanceProposal)
    private proposalRepo: Repository<GovernanceProposal>,

    @InjectRepository(Asset)
    private assetRepo: Repository<Asset>,

    private blockchainService: BlockchainService,
    private notificationOrchestrator: NotificationOrchestrator,
  ) {}

  private resolveProductAndGovernance(
    asset: Asset | null,
    productId?: string | null,
  ): { product: InvestmentProduct | null; governanceAddress?: string } {
    const products: InvestmentProduct[] = Array.isArray(asset?.products)
      ? asset.products
      : [];

    if (productId) {
      const targetProduct = products.find(
        (p) => String(p.id) === String(productId),
      );
      if (targetProduct?.governanceAddress) {
        return {
          product: targetProduct,
          governanceAddress: targetProduct.governanceAddress,
        };
      }
    }

    const deployed = [...products]
      .filter((p) => Boolean(p.governanceAddress))
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );

    return {
      product: deployed[0] ?? null,
      governanceAddress: deployed[0]?.governanceAddress ?? undefined,
    };
  }

  async proposeAction(
    assetId: string,
    description: string,
    duration: number,
    productId?: string | null,
  ) {
    const cleanDescription = String(description || '').trim();
    const numericDuration = Number(duration);

    if (!cleanDescription) {
      throw new BadRequestException('Proposal description is required.');
    }
    if (!Number.isFinite(numericDuration) || numericDuration <= 0) {
      throw new BadRequestException(
        'Proposal duration must be greater than zero.',
      );
    }

    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user', 'products'],
    });

    if (!asset) {
      throw new NotFoundException(`Asset ${assetId} not found.`);
    }

    const { product, governanceAddress } = this.resolveProductAndGovernance(
      asset,
      productId,
    );

    if (!governanceAddress) {
      throw new NotFoundException(
        'Governance contract not deployed for this asset or tranche.',
      );
    }

    const resolvedProductId = product?.id ?? productId ?? null;

    try {
      const tx = await this.blockchainService.createProposalOnChain(
        governanceAddress,
        cleanDescription,
        Math.floor(numericDuration),
      );

      const receipt = await tx.wait();

      if (!receipt || receipt.status === 0) {
        throw new BadRequestException('On-chain proposal transaction failed.');
      }

      let onChainProposalId: number | undefined = undefined;

      const govContractInterface = new ethers.Interface([
        'event ProposalCreated(uint256 indexed proposalId, string description, uint256 deadline)',
      ]);

      for (const log of receipt.logs) {
        try {
          const parsed = govContractInterface.parseLog(log as any);
          if (parsed?.name === 'ProposalCreated') {
            onChainProposalId = Number(parsed.args.proposalId);
            break;
          }
        } catch {
          // Ignore unrelated logs
        }
      }

      if (onChainProposalId === undefined) {
        const govContract = new ethers.Contract(
          governanceAddress,
          ['function proposalCount() view returns (uint256)'],
          this.blockchainService.getProvider(),
        );
        onChainProposalId = Number(await govContract.proposalCount());
      }

      const savedProposal = await this.proposalRepo.save({
        proposalId: onChainProposalId,
        asset: { id: assetId },
        productId: resolvedProductId,
        description: cleanDescription,
        status: 'ACTIVE',
        txHash: tx.hash,
      });

      try {
        const partnerUserId = asset.partner?.user?.id;
        if (partnerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            partnerUserId,
            'governance.proposal_created',
            {
              title: 'Governance Proposal Created',
              message: `A new proposal has been submitted for asset "${asset.title}"${product?.productName ? ` (${product.productName})` : ''}.`,
              proposalId: onChainProposalId,
              assetId,
              productId: resolvedProductId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to send proposal creation notification: ${err}`,
        );
      }

      return savedProposal;
    } catch (error: any) {
      this.logger.error(
        `Proposal creation failed for asset ${assetId}: ${error.message}`,
      );
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new BadRequestException(
        error.message || 'Failed to create governance proposal.',
      );
    }
  }

  async executeProposal(
    assetId: string,
    proposalId: number,
    productId?: string | null,
  ) {
    const numericProposalId = Number(proposalId);
    if (!Number.isInteger(numericProposalId) || numericProposalId <= 0) {
      throw new BadRequestException('Invalid proposal ID.');
    }

    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user', 'products'],
    });

    if (!asset) {
      throw new NotFoundException(`Asset ${assetId} not found.`);
    }

    const { product, governanceAddress } = this.resolveProductAndGovernance(
      asset,
      productId,
    );

    if (!governanceAddress) {
      throw new NotFoundException(
        'Governance contract not deployed for this asset or tranche.',
      );
    }

    const resolvedProductId = product?.id ?? productId ?? null;

    try {
      await this.blockchainService.executeProposalOnChain(
        governanceAddress,
        numericProposalId,
      );

      const whereClause: any = {
        asset: { id: assetId },
        proposalId: numericProposalId,
      };
      if (resolvedProductId) {
        whereClause.productId = resolvedProductId;
      }

      await this.proposalRepo.update(whereClause, { status: 'EXECUTED' });

      try {
        const partnerUserId = asset.partner?.user?.id;
        if (partnerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            partnerUserId,
            'governance.proposal_executed',
            {
              title: 'Governance Proposal Executed',
              message: `Proposal #${numericProposalId} for asset "${asset.title}" has been successfully executed.`,
              proposalId: numericProposalId,
              assetId,
              productId: resolvedProductId,
              timestamp: new Date(),
            },
          );
        }
      } catch (err) {
        this.logger.error(
          `Failed to send proposal execution notification: ${err}`,
        );
      }

      return { success: true };
    } catch (error: any) {
      this.logger.error(
        `Execution failed for asset ${assetId}: ${error.message}`,
      );
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new BadRequestException(
        error.message || 'Failed to execute proposal.',
      );
    }
  }

  async triggerLiquidation(
    assetId: string,
    governanceAddress: string,
    productId?: string | null,
  ) {
    if (!assetId || !governanceAddress) {
      throw new BadRequestException('Missing assetId or governanceAddress.');
    }

    const asset = await this.assetRepo.findOne({
      where: { id: assetId },
      relations: ['partner', 'partner.user'],
    });

    if (!asset) {
      throw new NotFoundException(`Asset ${assetId} not found.`);
    }

    const proposalWhere: any = productId
      ? { asset: { id: assetId }, productId }
      : { asset: { id: assetId } };

    try {
      await this.blockchainService.triggerLiquidationOnChain(governanceAddress);

      await this.proposalRepo.update(proposalWhere, { status: 'LIQUIDATED' });

      if (!productId) {
        await this.assetRepo.update({ id: assetId }, {
          status: 'LIQUIDATED',
        } as any);
      }

      try {
        const partnerUserId = asset.partner?.user?.id;
        if (partnerUserId) {
          await this.notificationOrchestrator.buildAndSave(
            partnerUserId,
            'governance.liquidated',
            {
              title: 'Asset Liquidated',
              message: `The liquidation kill-switch has been triggered for asset "${asset.title || assetId}".`,
              assetId,
              productId: productId || null,
              timestamp: new Date(),
            },
          );
        }
      } catch (err) {
        this.logger.error(`Failed to send liquidation notification: ${err}`);
      }

      return { success: true };
    } catch (error: any) {
      if (
        error.message?.includes('EnforcedPause') ||
        error.message?.includes('0xd93c0665') ||
        error.data === '0xd93c0665' ||
        error?.info?.error?.data === '0xd93c0665'
      ) {
        this.logger.warn(
          `Asset ${assetId} is already paused/liquidated on-chain. Syncing local database state...`,
        );

        await this.proposalRepo.update(proposalWhere, { status: 'LIQUIDATED' });
        if (!productId) {
          await this.assetRepo.update({ id: assetId }, {
            status: 'LIQUIDATED',
          } as any);
        }

        return {
          success: true,
          message: 'Already liquidated on-chain; state synced.',
        };
      }

      this.logger.error(
        `Liquidation failed for asset ${assetId}: ${error.message}`,
      );
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new BadRequestException(
        error.message || 'Failed to trigger liquidation.',
      );
    }
  }
}
