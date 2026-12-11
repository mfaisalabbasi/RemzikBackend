import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { GovernanceProposal } from '../../../governance/governance.entity';
import { InvestmentProduct } from '../../../asset/investment-product.entity';
import { User } from '../../../user/user.entity';

@Injectable()
export class GovernanceHandler {
  private readonly logger = new Logger(GovernanceHandler.name);

  constructor(private readonly dataSource: DataSource) {}

  private async resolveProductByAddress(
    manager: EntityManager,
    contractAddress?: string,
  ): Promise<InvestmentProduct | null> {
    if (!contractAddress) return null;

    return manager.findOne(InvestmentProduct, {
      where: [
        { governanceAddress: contractAddress },
        { tokenAddress: contractAddress },
      ],
      relations: ['asset'],
    });
  }

  async handleProposalCreated(eventData: {
    proposalId: string | number;
    assetAddress: string;
    description: string;
    txHash: string;
    blockNumber: number;
  }): Promise<void> {
    const { proposalId, assetAddress, description, txHash } = eventData;
    const numericProposalId = Number(proposalId);

    if (!Number.isInteger(numericProposalId) || numericProposalId <= 0) {
      this.logger.warn(`Skipping invalid ProposalCreated id: ${proposalId}`);
      return;
    }

    await this.dataSource.transaction(async (manager: EntityManager) => {
      const product = await this.resolveProductByAddress(manager, assetAddress);
      const asset = product?.asset;

      if (!product || !asset) {
        this.logger.error(
          `[GovernanceIndexer] Product/Asset not found for contract address: ${assetAddress}`,
        );
        return;
      }

      const existingProposal = await manager.findOne(GovernanceProposal, {
        where: {
          proposalId: numericProposalId,
          asset: { id: asset.id },
          productId: product.id,
        },
      });

      if (existingProposal) {
        if (!existingProposal.txHash && txHash) {
          existingProposal.txHash = txHash;
          await manager.save(existingProposal);
        }
        return;
      }

      const newProposal = manager.create(GovernanceProposal, {
        proposalId: numericProposalId,
        asset,
        productId: product.id,
        description,
        status: 'ACTIVE',
        txHash: txHash || null,
      });

      await manager.save(newProposal);

      this.logger.log(
        `[GovernanceIndexer] Indexed Proposal #${numericProposalId} for Asset ${asset.id} (Product ${product.id})`,
      );
    });
  }

  async handleVoted(eventData: {
    proposalId: string | number;
    assetAddress?: string;
    voterWallet: string;
    support: boolean;
    weight: string;
    txHash: string;
  }): Promise<void> {
    const { proposalId, assetAddress, voterWallet, support, weight } =
      eventData;
    const numericProposalId = Number(proposalId);

    await this.dataSource.transaction(async (manager: EntityManager) => {
      let proposal: GovernanceProposal | null = null;

      if (assetAddress) {
        const product = await this.resolveProductByAddress(
          manager,
          assetAddress,
        );
        if (product?.asset?.id) {
          proposal = await manager.findOne(GovernanceProposal, {
            where: {
              proposalId: numericProposalId,
              asset: { id: product.asset.id },
              productId: product.id,
            },
            relations: ['asset'],
          });
        }
      }

      if (!proposal) {
        proposal = await manager.findOne(GovernanceProposal, {
          where: { proposalId: numericProposalId },
          relations: ['asset'],
        });
      }

      if (!proposal) {
        this.logger.warn(
          `[GovernanceIndexer] Proposal #${numericProposalId} not found for vote event.`,
        );
        return;
      }

      const user = await manager.findOne(User, {
        where: { walletAddress: voterWallet },
      });

      if (!user) {
        this.logger.warn(
          `[GovernanceIndexer] Voter wallet ${voterWallet} has no linked local User profile yet.`,
        );
      }

      this.logger.log(
        `[GovernanceIndexer] Recorded vote on Proposal #${numericProposalId} by ${voterWallet} (Support: ${support}, Weight: ${weight})`,
      );
    });
  }

  async handleProposalExecuted(eventData: {
    proposalId: string | number;
    assetAddress?: string;
    txHash: string;
  }): Promise<void> {
    const { proposalId, assetAddress } = eventData;
    const numericProposalId = Number(proposalId);

    await this.dataSource.transaction(async (manager: EntityManager) => {
      let proposal: GovernanceProposal | null = null;

      if (assetAddress) {
        const product = await this.resolveProductByAddress(
          manager,
          assetAddress,
        );
        if (product?.asset?.id) {
          proposal = await manager.findOne(GovernanceProposal, {
            where: {
              proposalId: numericProposalId,
              asset: { id: product.asset.id },
              productId: product.id,
            },
          });
        }
      }

      if (!proposal) {
        proposal = await manager.findOne(GovernanceProposal, {
          where: { proposalId: numericProposalId },
        });
      }

      if (!proposal) {
        this.logger.warn(
          `[GovernanceIndexer] Proposal #${numericProposalId} not found for execution event.`,
        );
        return;
      }

      if (proposal.status === 'EXECUTED') {
        return;
      }

      await manager.update(
        GovernanceProposal,
        { id: proposal.id },
        { status: 'EXECUTED' },
      );

      this.logger.log(
        `[GovernanceIndexer] Proposal #${numericProposalId} marked EXECUTED.`,
      );
    });
  }
}
