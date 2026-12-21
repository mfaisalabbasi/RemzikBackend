import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Repository,
  EntityManager,
  DataSource,
  MoreThan,
  FindOptionsWhere,
} from 'typeorm';
import { Distribution, DistributionMode } from './distribution.entity';
import { Ownership } from '../ownership/ownership.entity';
import { WalletService } from 'src/wallet/wallet.service';
import { LedgerSource } from 'src/ledger/enums/ledger-source.enum';
import { PayoutStatus } from './enums/payout-status.enum';
import { Investment } from 'src/investment/investment.entity';
import { Asset } from 'src/asset/asset.entity';
import { AssetIncome } from 'src/asset/asset-income.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { BlockchainService } from 'src/blockchain/blockchain.service';
import { ethers } from 'ethers';
import { InvestorProfile } from 'src/investor/investor.entity';
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { NotificationOrchestrator } from 'src/notifications/notifications.orchestrator';
import { OrganizationService } from 'src/organization/organization.service';
import { OrganizationAuditService } from 'src/organization/audit.service';
import { OrganizationRole } from 'src/organization/enums/organization.enums';

const DISTRIBUTION_TRIGGER_ROLES: OrganizationRole[] = [
  OrganizationRole.ORG_ADMIN,
  OrganizationRole.FINANCE,
];

type AssetWithOptionalProduct = Omit<Asset, 'products'> & {
  products?: InvestmentProduct[];
  tokenAddress?: string;
};

type AssetWithProducts = Omit<Asset, 'products'> & {
  products?: InvestmentProduct[];
  tokenAddress?: string;
};

type IncomeWithOptionalProduct = Omit<AssetIncome, 'productId'> & {
  productId?: string | null;
};

export interface ApprovalSummary {
  totalGross: number;
  remzikRevenue: number;
  netInvestorPayout: number;
  batchId: string;
  productId: string | null;
  assetAddress: string;
  anchorTxHash: string | null;
  offChainCount: number;
  onChainCount: number;
  merkleRoot: string | null;
  totalOnChainAmount: number;
}

export interface ApprovalResult {
  success: boolean;
  summary: ApprovalSummary;
}

@Injectable()
export class DistributionService {
  private readonly logger = new Logger(DistributionService.name);
  private readonly PLATFORM_FEE_PERCENT = 0.01;
  private readonly ADMIN_WALLET_USER_ID = 'SYSTEM_REVENUE_ACCOUNT';
  private readonly TOKEN_DECIMALS = Number(process.env.TOKEN_DECIMALS || 6);

  constructor(
    @InjectRepository(Investment)
    private readonly investmentRepo: Repository<Investment>,
    @InjectRepository(Distribution)
    private readonly distributionRepo: Repository<Distribution>,
    private readonly walletService: WalletService,
    private readonly dataSource: DataSource,
    private readonly blockchainService: BlockchainService,
    private readonly notificationOrchestrator: NotificationOrchestrator,
    private readonly orgService: OrganizationService,
    private readonly auditService: OrganizationAuditService,
  ) {}

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  private isPgUniqueViolation(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { code?: string; driverError?: { code?: string } };
    return e.code === '23505' || e.driverError?.code === '23505';
  }

  private resolveTokenAddressForAsset(
    asset: AssetWithOptionalProduct | undefined,
    productId?: string | null,
  ): string | undefined {
    const products: InvestmentProduct[] = Array.isArray(asset?.products)
      ? asset.products
      : [];

    if (productId) {
      const matched = products.find((p) => p.id === productId);
      if (matched?.tokenAddress) {
        return matched.tokenAddress;
      }
    }

    const tokenized = [...products]
      .filter((p) => Boolean(p?.tokenAddress))
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    return tokenized[0]?.tokenAddress ?? asset?.tokenAddress ?? undefined;
  }

  private generateMerkleTreeFromEntries(
    entries: Array<{ address: string; weiAmount: string }>,
  ): {
    root: string;
    proofs: string[][];
  } {
    if (entries.length === 0) return { root: ethers.ZeroHash, proofs: [] };

    const values = entries.map((e) => [e.address, e.weiAmount]);
    const tree = StandardMerkleTree.of(values, ['address', 'uint256']);

    const proofs = entries.map((_, i) => tree.getProof(i));

    return { root: tree.root, proofs };
  }

  private async authorizeAssetDistributionActor(
    userId: string,
    asset: Asset | undefined,
    requestedOrgId?: string,
  ): Promise<{
    organizationId: string | null;
    orgRole: OrganizationRole | null;
    walletOwnerUserId: string;
  }> {
    if (!asset) {
      throw new NotFoundException('Underlying asset not found.');
    }

    const targetOrgId = requestedOrgId || asset.organizationId || undefined;
    const activeOrg = await this.orgService.getActiveMembershipForUser(
      userId,
      targetOrgId,
    );

    if (activeOrg && asset.organizationId === activeOrg.organization.id) {
      if (!DISTRIBUTION_TRIGGER_ROLES.includes(activeOrg.membership.role)) {
        throw new ForbiddenException(
          `Role ${activeOrg.membership.role} cannot trigger yield distributions. Required: ORG_ADMIN or FINANCE.`,
        );
      }

      const walletOwnerUserId = asset.partner?.user?.id || userId;

      return {
        organizationId: activeOrg.organization.id,
        orgRole: activeOrg.membership.role,
        walletOwnerUserId,
      };
    }

    if (asset.partner?.user?.id === userId) {
      return {
        organizationId: asset.organizationId || null,
        orgRole: null,
        walletOwnerUserId: userId,
      };
    }

    throw new ForbiddenException(
      'Unauthorized access: Asset organization or partner ownership mismatch.',
    );
  }

  async triggerDistributionFromIncome(
    incomeId: string,
    partnerUserId: string,
    productId?: string | null,
    requestedOrgId?: string,
  ) {
    if (!partnerUserId) {
      throw new BadRequestException(
        'Partner authentication identity context is missing.',
      );
    }

    return await this.dataSource.transaction(async (manager) => {
      const income = (await manager
        .getRepository(AssetIncome)
        .createQueryBuilder('income')
        .setLock('pessimistic_write')
        .where('income.id = :incomeId', { incomeId })
        .getOne()) as IncomeWithOptionalProduct | null;

      if (!income) {
        throw new NotFoundException('Income record not found.');
      }

      if (income.isDistributed) {
        throw new BadRequestException(
          'This revenue has already been distributed to investors.',
        );
      }

      const fullAssetContext = await manager.findOne(AssetIncome, {
        where: { id: incomeId },
        relations: ['asset', 'asset.partner', 'asset.partner.user'],
      });

      await this.authorizeAssetDistributionActor(
        partnerUserId,
        fullAssetContext?.asset,
        requestedOrgId,
      );

      const resolvedProductId = productId ?? income.productId ?? null;
      const deterministicBatchId = `BATCH-INC-${incomeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24)}`;

      const existingBatch = await manager.findOne(Distribution, {
        where: { batchId: deterministicBatchId },
      });
      if (existingBatch) {
        return {
          success: true,
          batchId: deterministicBatchId,
          productId: resolvedProductId,
          status: 'PENDING_ADMIN_APPROVAL',
          alreadyExists: true,
        };
      }

      income.isDistributed = true;
      await manager.save(AssetIncome, income);

      return this.triggerYieldDistribution(
        partnerUserId,
        fullAssetContext!.asset.id,
        Number(income.netAmount),
        manager,
        resolvedProductId,
        requestedOrgId,
        deterministicBatchId,
      );
    });
  }

  async triggerYieldDistribution(
    partnerUserId: string,
    assetId: string,
    totalAmount: number,
    existingManager?: EntityManager,
    productId?: string | null,
    requestedOrgId?: string,
    explicitBatchId?: string,
  ) {
    if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
      throw new BadRequestException(
        'Distribution amount must be greater than zero.',
      );
    }

    let batchIdResult = '';
    let auditedOrgId: string | null = null;
    let auditedOrgRole: OrganizationRole | null = null;
    const resolvedProductId = productId ?? null;

    const work = async (manager: EntityManager) => {
      const asset = await manager.findOne(Asset, {
        where: { id: assetId },
        relations: ['partner', 'partner.user'],
      });

      const auth = await this.authorizeAssetDistributionActor(
        partnerUserId,
        asset || undefined,
        requestedOrgId,
      );
      auditedOrgId = auth.organizationId;
      auditedOrgRole = auth.orgRole;

      const partnerBalance = await this.walletService.getAvailableBalance(
        auth.walletOwnerUserId,
      );
      if (partnerBalance < totalAmount) {
        throw new BadRequestException(
          `Insufficient wallet balance. Needed: SAR ${totalAmount}, Available: SAR ${partnerBalance}.`,
        );
      }

      const ownershipWhere: FindOptionsWhere<Ownership> = resolvedProductId
        ? { assetId, productId: resolvedProductId, units: MoreThan(0) }
        : { assetId, units: MoreThan(0) };

      let currentHolders = await manager.find(Ownership, {
        where: ownershipWhere,
        relations: ['asset', 'product', 'investor', 'investor.user'],
      });

      if (currentHolders.length === 0 && resolvedProductId) {
        currentHolders = await manager.find(Ownership, {
          where: { assetId, units: MoreThan(0) },
          relations: ['asset', 'product', 'investor', 'investor.user'],
        });
      }

      if (currentHolders.length === 0) {
        throw new BadRequestException(
          'No eligible investors found for this asset or tranche.',
        );
      }

      const totalUnitsCirculating = currentHolders.reduce(
        (sum, h) => sum + Number(h.units),
        0,
      );

      const batchId =
        explicitBatchId || `BATCH-${Date.now()}-${assetId.substring(0, 4)}`;
      batchIdResult = batchId;
      let allocatedGrossTotal = 0;

      for (let i = 0; i < currentHolders.length; i++) {
        const holder = currentHolders[i];
        const isLastInvestor = i === currentHolders.length - 1;
        const holderProductId = resolvedProductId ?? holder.productId ?? null;

        let grossUserYield = 0;

        if (isLastInvestor) {
          const rawLastYield = totalAmount - allocatedGrossTotal;
          grossUserYield = Math.max(0, Math.round(rawLastYield * 100) / 100);
        } else {
          const userShareOfUnits = Number(holder.units) / totalUnitsCirculating;
          grossUserYield =
            Math.round(totalAmount * userShareOfUnits * 100) / 100;
          allocatedGrossTotal += grossUserYield;
        }

        const preferredMode =
          holder.investor.distributionMode || DistributionMode.OFF_CHAIN;

        try {
          await manager.save(
            manager.create(Distribution, {
              asset: holder.asset,
              product: holderProductId
                ? ({ id: holderProductId } as InvestmentProduct)
                : null,
              productId: holderProductId,
              investor: holder.investor,
              amount: grossUserYield,
              period: new Date().toISOString(),
              status: PayoutStatus.PENDING,
              distributionMode: preferredMode,
              batchId,
            }),
          );
        } catch (err: unknown) {
          if (this.isPgUniqueViolation(err)) {
            this.logger.warn(
              `Duplicate distribution skipped for batch ${batchId}, investor ${holder.investor.id}`,
            );
          } else {
            throw err;
          }
        }
      }

      return {
        success: true,
        batchId,
        productId: resolvedProductId,
        status: 'PENDING_ADMIN_APPROVAL',
        totalGrossAmount: totalAmount,
        investorCount: currentHolders.length,
      };
    };

    const res = existingManager
      ? await work(existingManager)
      : await this.dataSource.transaction(work);

    if (auditedOrgId && partnerUserId) {
      await this.auditService.record({
        organizationId: auditedOrgId,
        actorUserId: partnerUserId,
        actorOrgRole: auditedOrgRole,
        action: 'DISTRIBUTION_BATCH_TRIGGERED',
        entityType: 'DistributionBatch',
        entityId: batchIdResult,
        metadata: {
          assetId,
          productId: resolvedProductId,
          totalGrossAmount: totalAmount,
          investorCount: res.investorCount,
        },
      });
    }

    try {
      await this.notificationOrchestrator.buildAndSave(
        partnerUserId,
        'distribution.batched',
        {
          title: 'Distribution Batch Created',
          message: `Yield distribution batch ${batchIdResult} for SAR ${totalAmount} has been submitted for approval.`,
          batchId: batchIdResult,
          productId: resolvedProductId,
          amount: totalAmount,
          timestamp: new Date(),
        },
      );
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send distribution batch notification: ${this.formatError(err)}`,
      );
    }

    return res;
  }

  async approveDistributionBatch(
    batchId: string,
    actorUserId?: string,
    requestedOrgId?: string,
  ): Promise<ApprovalResult> {
    const cleanBatchId = batchId.trim();

    const pendingPayouts = await this.distributionRepo.find({
      where: { batchId: cleanBatchId, status: PayoutStatus.PENDING },
      relations: [
        'investor',
        'investor.user',
        'asset',
        'asset.partner',
        'asset.partner.user',
        'asset.products',
        'product',
      ],
    });

    if (pendingPayouts.length === 0) {
      throw new NotFoundException('Batch not found or already processed.');
    }

    const batchOrgId = pendingPayouts[0].asset?.organizationId || null;
    if (requestedOrgId && batchOrgId && requestedOrgId !== batchOrgId) {
      throw new ForbiddenException(
        'Organization header does not match distribution batch tenant.',
      );
    }

    const partnerUserId = pendingPayouts[0].asset?.partner?.user?.id;
    if (!partnerUserId) {
      throw new BadRequestException(
        'Partner user account not found for distribution batch.',
      );
    }

    const assetTitle = pendingPayouts[0].asset.title;
    const batchProductId =
      pendingPayouts[0].productId ?? pendingPayouts[0].product?.id ?? null;
    const resolvedAssetAddress = this.resolveTokenAddressForAsset(
      pendingPayouts[0].asset as AssetWithProducts,
      batchProductId,
    );

    const totalGrossAmount =
      Math.round(
        pendingPayouts.reduce((sum, p) => sum + Number(p.amount || 0), 0) * 100,
      ) / 100;

    if (!Number.isFinite(totalGrossAmount) || totalGrossAmount <= 0) {
      throw new BadRequestException(
        `Distribution batch ${cleanBatchId} has an invalid gross amount (${totalGrossAmount}).`,
      );
    }

    const platformFee =
      Math.round(totalGrossAmount * this.PLATFORM_FEE_PERCENT * 100) / 100;
    const totalNetToInvestors =
      Math.round((totalGrossAmount - platformFee) * 100) / 100;

    const offChainList = pendingPayouts.filter(
      (p) =>
        (p.investor?.distributionMode ?? p.distributionMode) ===
        DistributionMode.OFF_CHAIN,
    );
    const onChainList = pendingPayouts.filter(
      (p) =>
        (p.investor?.distributionMode ?? p.distributionMode) ===
        DistributionMode.ON_CHAIN,
    );

    let distributedNetTotal = 0;
    const offChainAllocations: Array<{
      payout: (typeof offChainList)[0];
      netYield: number;
    }> = [];

    for (let i = 0; i < offChainList.length; i++) {
      const payout = offChainList[i];
      const isLastOverall =
        i === offChainList.length - 1 && onChainList.length === 0;

      const individualNetYield = isLastOverall
        ? Math.max(
            0,
            Math.round((totalNetToInvestors - distributedNetTotal) * 100) / 100,
          )
        : Math.round(
            Number(payout.amount) * (1 - this.PLATFORM_FEE_PERCENT) * 100,
          ) / 100;

      if (!isLastOverall) {
        distributedNetTotal += individualNetYield;
      }
      offChainAllocations.push({ payout, netYield: individualNetYield });
    }

    let totalOnChainNetGross = 0;
    const onChainEntries: Array<{
      payout: (typeof onChainList)[0];
      netYield: number;
      address: string;
      weiAmount: string;
    }> = [];

    for (let i = 0; i < onChainList.length; i++) {
      const payout = onChainList[i];
      const isLastOnChain = i === onChainList.length - 1;

      const individualNetYield = isLastOnChain
        ? Math.max(
            0,
            Math.round((totalNetToInvestors - distributedNetTotal) * 100) / 100,
          )
        : Math.round(
            Number(payout.amount) * (1 - this.PLATFORM_FEE_PERCENT) * 100,
          ) / 100;

      if (!isLastOnChain) {
        distributedNetTotal += individualNetYield;
      }

      if (individualNetYield <= 0) {
        continue;
      }

      const weiAmountString = ethers
        .parseUnits(individualNetYield.toFixed(2), this.TOKEN_DECIMALS)
        .toString();

      if (BigInt(weiAmountString) <= 0n) {
        continue;
      }

      totalOnChainNetGross += individualNetYield;

      const userWallet = payout.investor?.user?.walletAddress?.trim();
      if (!userWallet || !ethers.isAddress(userWallet)) {
        throw new BadRequestException(
          `Investor ${payout.investor?.id} selected ON_CHAIN distribution but has no valid wallet address.`,
        );
      }

      const normalizedAddress = ethers.getAddress(userWallet);

      onChainEntries.push({
        payout,
        netYield: individualNetYield,
        address: normalizedAddress,
        weiAmount: weiAmountString,
      });
    }

    onChainEntries.sort((a, b) => a.address.localeCompare(b.address));

    const { root: merkleRoot, proofs } = this.generateMerkleTreeFromEntries(
      onChainEntries.map((e) => ({
        address: e.address,
        weiAmount: e.weiAmount,
      })),
    );

    let anchorTxHash: string | null = null;
    if (onChainEntries.length > 0 || offChainAllocations.length > 0) {
      if (!resolvedAssetAddress || !ethers.isAddress(resolvedAssetAddress)) {
        throw new BadRequestException(
          'Asset or tranche token contract address is missing or invalid for on-chain yield recording.',
        );
      }
      const notaryTargetAddress = ethers.getAddress(resolvedAssetAddress);

      try {
        if (onChainEntries.length > 0) {
          const totalOnChainWei = ethers
            .parseUnits(totalOnChainNetGross.toFixed(2), this.TOKEN_DECIMALS)
            .toString();

          this.logger.debug(
            `[Merkle Debug] Anchoring root ${merkleRoot} for batch ${cleanBatchId}`,
          );

          const receipt =
            await this.blockchainService.recordYieldWithMerkleOnChain(
              cleanBatchId,
              notaryTargetAddress,
              merkleRoot,
              totalOnChainWei,
            );
          anchorTxHash = receipt?.hash || null;
        } else {
          const netInvestorPayoutWei = ethers
            .parseUnits(totalNetToInvestors.toFixed(2), this.TOKEN_DECIMALS)
            .toString();

          const tx = (await this.blockchainService.recordYieldOnChain(
            cleanBatchId,
            notaryTargetAddress,
            netInvestorPayoutWei,
          )) as { hash?: string };
          anchorTxHash = tx?.hash || null;
        }
      } catch (error: unknown) {
        const errObj = error as { reason?: string; message?: string };
        this.logger.error(
          `On-chain yield anchoring failed for batch ${cleanBatchId}: ${this.formatError(error)}`,
        );
        throw new BadRequestException(
          `On-chain yield anchoring failed (batch remains PENDING): ${errObj.reason || errObj.message || this.formatError(error)}`,
        );
      }
    }

    let result: ApprovalResult;
    try {
      result = await this.dataSource.transaction(async (manager) => {
        await this.walletService.debitAvailable(
          partnerUserId,
          totalGrossAmount,
          manager,
        );

        if (platformFee > 0) {
          await this.walletService.credit(
            this.ADMIN_WALLET_USER_ID,
            platformFee,
            LedgerSource.DISTRIBUTION,
            `REVENUE: 1% Fee from ${assetTitle} Distribution`,
            manager,
          );
        }

        for (const item of offChainAllocations) {
          if (item.netYield > 0) {
            await this.walletService.creditEarned(
              item.payout.investor.user.id,
              item.netYield,
              LedgerSource.DISTRIBUTION,
              `CREDIT: Yield from ${assetTitle} (Net of Platform Fee)`,
              manager,
            );
          }

          item.payout.status = PayoutStatus.PAID;
          item.payout.amount = item.netYield;
          await manager.save(item.payout);
        }

        for (let i = 0; i < onChainEntries.length; i++) {
          const entry = onChainEntries[i];
          const proofArray = proofs[i] || [];
          entry.payout.merkleProof = proofArray;
          entry.payout.amount = entry.netYield;
          entry.payout.status = PayoutStatus.READY;
          entry.payout.distributionMode = DistributionMode.ON_CHAIN;

          await manager.query(
            `UPDATE distributions SET "merkleProof" = $1::jsonb, amount = $2, status = 'READY', "distributionMode" = 'ON_CHAIN' WHERE id = $3`,
            [JSON.stringify(proofArray), entry.payout.amount, entry.payout.id],
          );
        }

        return {
          success: true,
          summary: {
            totalGross: totalGrossAmount,
            remzikRevenue: platformFee,
            netInvestorPayout: totalNetToInvestors,
            batchId: cleanBatchId,
            productId: batchProductId,
            assetAddress: resolvedAssetAddress || '',
            anchorTxHash,
            offChainCount: offChainList.length,
            onChainCount: onChainEntries.length,
            merkleRoot: onChainEntries.length > 0 ? merkleRoot : null,
            totalOnChainAmount: totalOnChainNetGross,
          },
        };
      });
    } catch (dbErr: unknown) {
      if (anchorTxHash) {
        this.logger.error(
          `[CRITICAL SYNC ALERT] Batch ${cleanBatchId} anchored on-chain (txHash=${anchorTxHash}), but DB commit failed: ${this.formatError(dbErr)}`,
        );
      }
      throw dbErr;
    }

    if (batchOrgId && actorUserId) {
      const membership = await this.orgService.getActiveMembershipForUser(
        actorUserId,
        batchOrgId,
      );
      await this.auditService.record({
        organizationId: batchOrgId,
        actorUserId,
        actorOrgRole: membership?.membership.role ?? null,
        action: 'DISTRIBUTION_BATCH_APPROVED',
        entityType: 'DistributionBatch',
        entityId: cleanBatchId,
        metadata: {
          totalGross: result.summary.totalGross,
          remzikRevenue: result.summary.remzikRevenue,
          netInvestorPayout: result.summary.netInvestorPayout,
          anchorTxHash: result.summary.anchorTxHash,
          offChainCount: result.summary.offChainCount,
          onChainCount: result.summary.onChainCount,
        },
      });
    }

    return result;
  }

  async getGlobalPendingBatches(requestedOrgId?: string) {
    if (requestedOrgId) {
      return this.dataSource.query(
        `
        SELECT 
          d."batchId", 
          d."productId",
          p."productName" as "trancheName",
          a."title" as "assetTitle",
          d."period",
          COUNT(d.id)::int as "investorCount", 
          SUM(d.amount)::float as "totalAmount",
          MIN(d."createdAt") as "requestedAt"
        FROM distributions d
        JOIN assets a ON d."assetId" = a.id
        LEFT JOIN investment_products p ON d."productId" = p.id
        WHERE d.status::text IN ('PENDING', 'PENDING_CLAIM')
          AND a."organizationId"::text = $1
        GROUP BY d."batchId", d."productId", p."productName", a."title", d."period"
        ORDER BY "requestedAt" ASC
      `,
        [requestedOrgId],
      ) as Promise<unknown>;
    }

    return this.dataSource.query(`
      SELECT 
        d."batchId", 
        d."productId",
        p."productName" as "trancheName",
        a."title" as "assetTitle",
        d."period",
        COUNT(d.id)::int as "investorCount", 
        SUM(d.amount)::float as "totalAmount",
        MIN(d."createdAt") as "requestedAt"
      FROM distributions d
      JOIN assets a ON d."assetId" = a.id
      LEFT JOIN investment_products p ON d."productId" = p.id
      WHERE d.status::text IN ('PENDING', 'PENDING_CLAIM')
      GROUP BY d."batchId", d."productId", p."productName", a."title", d."period"
      ORDER BY "requestedAt" ASC
    `) as Promise<unknown>;
  }

  async rejectDistributionBatch(
    batchId: string,
    reason: string,
    actorUserId?: string,
    requestedOrgId?: string,
  ) {
    const cleanBatchId = batchId.trim();

    const sample = await this.distributionRepo.findOne({
      where: { batchId: cleanBatchId, status: PayoutStatus.PENDING },
      relations: ['asset'],
    });

    const batchOrgId = sample?.asset?.organizationId || null;
    if (requestedOrgId && batchOrgId && requestedOrgId !== batchOrgId) {
      throw new ForbiddenException(
        'Organization header does not match distribution batch tenant.',
      );
    }

    const deleted = await this.distributionRepo.delete({
      batchId: cleanBatchId,
      status: PayoutStatus.PENDING,
    });

    if (batchOrgId && actorUserId) {
      const membership = await this.orgService.getActiveMembershipForUser(
        actorUserId,
        batchOrgId,
      );
      await this.auditService.record({
        organizationId: batchOrgId,
        actorUserId,
        actorOrgRole: membership?.membership.role ?? null,
        action: 'DISTRIBUTION_BATCH_REJECTED',
        entityType: 'DistributionBatch',
        entityId: cleanBatchId,
        metadata: { reason },
      });
    }

    return deleted;
  }

  async getUserMerkleProof(batchId: string, userId: string) {
    const cleanBatchId = batchId.trim();

    const rows = (await this.dataSource.query(
      `SELECT d.id, d."batchId", d."productId", d.amount, d."merkleProof", u."walletAddress", d.status
       FROM distributions d
       JOIN "investor_profiles" i ON d."investorId" = i.id
       JOIN "users" u ON i."userId" = u.id
       WHERE d."batchId" = $1 
         AND u.id = $2
         AND d."distributionMode" = 'ON_CHAIN'
       LIMIT 1`,
      [cleanBatchId, userId],
    )) as Array<{
      id: string;
      batchId: string;
      productId: string | null;
      amount: string | number;
      merkleProof: unknown;
      walletAddress: string;
      status: string;
    }>;

    if (!rows || rows.length === 0) {
      throw new NotFoundException(
        'On-chain distribution record or wallet not found for user in this batch.',
      );
    }

    const record = rows[0];

    if (record.status === String(PayoutStatus.PAID)) {
      throw new BadRequestException('This yield has already been claimed.');
    }

    if (!record.merkleProof || !Array.isArray(record.merkleProof)) {
      throw new NotFoundException(
        'Merkle proof not found or invalid for this distribution record.',
      );
    }

    const amtFloat = Number(record.amount);
    if (Number.isNaN(amtFloat)) {
      throw new BadRequestException(
        'Invalid payout amount format in distribution record.',
      );
    }

    const weiAmountString = ethers
      .parseUnits(amtFloat.toFixed(2), this.TOKEN_DECIMALS)
      .toString();

    const normalizedAddress = ethers.getAddress(record.walletAddress.trim());

    return {
      batchId: cleanBatchId,
      productId: record.productId || null,
      account: normalizedAddress,
      amount: weiAmountString,
      proof: record.merkleProof as string[],
    };
  }

  async confirmOnChainClaim(batchId: string, userId: string, txHash?: string) {
    const cleanBatchId = batchId.trim();
    const normalizedTxHash = txHash ? txHash.trim().toLowerCase() : null;

    if (normalizedTxHash && !ethers.isHexString(normalizedTxHash, 32)) {
      throw new BadRequestException('Invalid claim transaction hash.');
    }

    const result = await this.dataSource.transaction(async (manager) => {
      const investor = await manager.findOne(InvestorProfile, {
        where: { user: { id: userId } },
      });

      if (!investor) {
        throw new NotFoundException('Investor profile not found for user.');
      }

      if (normalizedTxHash) {
        const existingWithHash = await manager.findOne(Distribution, {
          where: { claimTxHash: normalizedTxHash },
          relations: ['investor'],
        });
        if (existingWithHash && existingWithHash.investor?.id !== investor.id) {
          throw new ConflictException(
            'Claim transaction hash is already associated with another investor.',
          );
        }
      }

      const distribution = await manager
        .getRepository(Distribution)
        .createQueryBuilder('dist')
        .setLock('pessimistic_write')
        .where('dist.batchId = :batchId', { batchId: cleanBatchId })
        .andWhere('dist.investorId = :investorId', { investorId: investor.id })
        .getOne();

      if (!distribution) {
        throw new NotFoundException(
          'On-chain distribution record not found for user.',
        );
      }

      if (distribution.status === PayoutStatus.PAID) {
        if (
          normalizedTxHash &&
          distribution.claimTxHash &&
          distribution.claimTxHash.toLowerCase() !== normalizedTxHash
        ) {
          throw new ConflictException(
            'Distribution was already claimed with a different transaction hash.',
          );
        }
        return {
          success: true,
          status: PayoutStatus.PAID,
          alreadyConfirmed: true,
        };
      }

      distribution.status = PayoutStatus.PAID;
      distribution.claimedAt = new Date();
      if (normalizedTxHash) {
        distribution.claimTxHash = normalizedTxHash;
      }

      try {
        await manager.save(distribution);
      } catch (err: unknown) {
        if (this.isPgUniqueViolation(err)) {
          throw new ConflictException(
            'Claim transaction hash is already in use.',
          );
        }
        throw err;
      }

      return {
        success: true,
        status: PayoutStatus.PAID,
        alreadyConfirmed: false,
      };
    });

    if (!result.alreadyConfirmed) {
      try {
        this.logger.log(
          `Triggering distribution.claimed notification for user: ${userId}`,
        );
        await this.notificationOrchestrator.buildAndSave(
          userId,
          'distribution.claimed',
          {
            title: 'Yield Claimed Successfully',
            message: `Your on-chain yield claim for batch ${cleanBatchId} has been successfully verified and completed.`,
            batchId: cleanBatchId,
            timestamp: new Date(),
          },
        );
        this.logger.log(
          `Claim notification successfully created and dispatched.`,
        );
      } catch (err: unknown) {
        const stack = err instanceof Error ? err.stack : undefined;
        this.logger.error(
          `Failed to send claim notification FULL ERROR: ${this.formatError(err)}`,
          stack,
        );
      }
    }

    return { success: result.success, status: result.status };
  }

  async getUserDistributions(userId: string) {
    const investor = await this.dataSource
      .getRepository(InvestorProfile)
      .findOne({
        where: { user: { id: userId } },
      });

    if (!investor) {
      return [];
    }

    return await this.distributionRepo.find({
      where: { investor: { id: investor.id } },
      relations: ['asset', 'product'],
      order: { createdAt: 'DESC' },
    });
  }
}
