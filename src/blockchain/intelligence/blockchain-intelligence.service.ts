import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ethers } from 'ethers';
import { BlockchainService } from '../blockchain.service';
import { ChainIndexerCheckpoint } from '../entities/chain-indexer-checkpoint.entity';
import { ChainTrackedContract } from '../entities/chain-tracked-contract.entity';
import { ChainTokenTransfer } from '../entities/chain-token-transfer.entity';
import { ChainWalletRecovery } from '../entities/chain-wallet-recovery.entity';
import { ChainMarketplaceListing } from '../entities/chain-marketplace-listing.entity';
import { ChainReconciliationFinding } from '../entities/chain-reconciliation-finding.entity';
import { InvestmentProduct } from '../../asset/investment-product.entity';

const ERC20_READ_ABI = [
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
];

const MARKETPLACE_READ_ABI = [
  'function getListing(string listingId) view returns (address seller, address token, address paymentToken, uint256 amount, uint256 pricePerUnit, bool active)',
];

const PROTOCOL_CONTRACT_TYPES = new Set([
  'IdentityRegistry',
  'AssetFactory',
  'Marketplace',
  'YieldNotary',
  'RecoveryManager',
  'PriceOracle',
]);

@Injectable()
export class BlockchainIntelligenceService {
  private readonly logger = new Logger(BlockchainIntelligenceService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly blockchainService: BlockchainService,
    @InjectRepository(ChainIndexerCheckpoint)
    private readonly checkpointRepo: Repository<ChainIndexerCheckpoint>,
    @InjectRepository(ChainTrackedContract)
    private readonly contractRepo: Repository<ChainTrackedContract>,
    @InjectRepository(ChainTokenTransfer)
    private readonly transferRepo: Repository<ChainTokenTransfer>,
    @InjectRepository(ChainWalletRecovery)
    private readonly recoveryRepo: Repository<ChainWalletRecovery>,
    @InjectRepository(ChainMarketplaceListing)
    private readonly listingRepo: Repository<ChainMarketplaceListing>,
    @InjectRepository(ChainReconciliationFinding)
    private readonly reconciliationRepo: Repository<ChainReconciliationFinding>,
  ) {}

  private buildProvenance(params: {
    blockNumber: number | null;
    source: 'rpc_direct' | 'indexed_event' | 'hybrid';
    freshness: 'live' | 'cached' | 'stale' | 'error';
    contractAddress?: string | null;
    errorMessage?: string | null;
  }) {
    const chainId = this.blockchainService.getChainId();
    return {
      chainId,
      networkName: `remzik-${chainId}`,
      contractAddress: params.contractAddress ?? null,
      blockNumber: params.blockNumber,
      syncedAt: new Date().toISOString(),
      source: params.source,
      freshness: params.freshness,
      errorMessage: params.errorMessage ?? null,
    };
  }

  private resolveMarketplaceAddress(): string | null {
    const raw = this.blockchainService.getMarketplaceAddress?.();
    if (!raw || !ethers.isAddress(raw)) return null;
    return ethers.getAddress(raw).toLowerCase();
  }

  private normalizeAddr(addr?: string | null): string | null {
    if (!addr || !ethers.isAddress(addr)) return null;
    return ethers.getAddress(addr).toLowerCase();
  }

  async getOverview() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();

    try {
      const [headBlock, contracts, checkpoint, products] = await Promise.all([
        provider.getBlockNumber(),
        this.contractRepo.find({ where: { chainId, isActive: true } }),
        this.checkpointRepo.findOne({
          where: { chainId, scopeKey: 'global' },
        }),
        this.dataSource
          .getRepository(InvestmentProduct)
          .find({ relations: ['asset'] })
          .catch(() => [] as InvestmentProduct[]),
      ]);

      const activeTokensCount = contracts.filter(
        (c) => c.contractType === 'AssetToken',
      ).length;

      const productAssetIds = new Set(
        products
          .map((p) => p.asset?.id)
          .filter((id): id is string => Boolean(id)),
      );
      const contractAssetIds = new Set(
        contracts
          .map((c) => c.assetId)
          .filter((id): id is string => Boolean(id)),
      );
      const uniqueAssetsCount =
        productAssetIds.size > 0 ? productAssetIds.size : contractAssetIds.size;

      const uniqueTranchesCount =
        products.length > 0
          ? products.length
          : new Set(
              contracts
                .map((c) => c.productId)
                .filter((id): id is string => Boolean(id)),
            ).size;

      const lastIndexed = checkpoint ? Number(checkpoint.lastIndexedBlock) : 0;
      const lagBlocks = Math.max(0, headBlock - lastIndexed);

      return {
        provenance: this.buildProvenance({
          blockNumber: headBlock,
          source: 'hybrid',
          freshness: 'live',
        }),
        headBlock,
        trackedContractsCount: contracts.length,
        activeTokensCount,
        uniqueAssetsCount,
        uniqueTranchesCount,
        checkpoint: checkpoint
          ? {
              scopeKey: checkpoint.scopeKey,
              lastIndexedBlock: checkpoint.lastIndexedBlock,
              lastObservedBlock: checkpoint.lastObservedBlock,
              lagBlocks,
              status: checkpoint.status,
              lastError: checkpoint.lastError,
              lastRunAt: checkpoint.lastRunAt,
            }
          : null,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`getOverview degraded: ${msg}`);
      return {
        provenance: this.buildProvenance({
          blockNumber: null,
          source: 'hybrid',
          freshness: 'error',
          errorMessage: msg,
        }),
        headBlock: 0,
        trackedContractsCount: 0,
        activeTokensCount: 0,
        uniqueAssetsCount: 0,
        uniqueTranchesCount: 0,
        checkpoint: null,
      };
    }
  }

  async getTokens() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const tokenContracts = await this.contractRepo.find({
      where: { chainId, contractType: 'AssetToken', isActive: true },
    });

    const items = await Promise.all(
      tokenContracts.map(async (c) => {
        const contract = new ethers.Contract(
          c.address,
          ERC20_READ_ABI,
          provider,
        );
        const [name, symbol, decimals, totalSupply, transfers] =
          await Promise.all([
            contract.name().catch(() => c.label),
            contract.symbol().catch(() => null),
            contract.decimals().catch(() => 18),
            contract.totalSupply().catch(() => 0n),
            this.transferRepo.find({
              where: { chainId, tokenAddress: c.address.toLowerCase() },
            }),
          ]);

        let minted = 0n;
        let burned = 0n;
        for (const t of transfers) {
          const amt = BigInt(t.amountRaw || '0');
          if (t.isMint) minted += amt;
          if (t.isBurn) burned += amt;
        }

        return {
          address: c.address,
          assetId: c.assetId ?? null,
          assetTitle: c.assetTitle ?? null,
          productId: c.productId ?? null,
          productName: c.productName ?? null,
          name: String(name),
          symbol: symbol ? String(symbol) : null,
          decimals: Number(decimals),
          totalSupplyRaw: BigInt(totalSupply).toString(),
          mintedRaw: minted.toString(),
          burnedRaw: burned.toString(),
          transferCount: transfers.length,
          provenance: this.buildProvenance({
            blockNumber: headBlock,
            source: 'hybrid',
            freshness: 'live',
            contractAddress: c.address,
          }),
        };
      }),
    );

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'hybrid',
        freshness: 'live',
      }),
      items,
    };
  }

  async getTokenFlows(tokenAddress?: string) {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const [tokens, contracts, transfers, recoveries] = await Promise.all([
      this.contractRepo.find({
        where: tokenAddress
          ? {
              chainId,
              contractType: 'AssetToken',
              address: tokenAddress.toLowerCase(),
              isActive: true,
            }
          : { chainId, contractType: 'AssetToken', isActive: true },
      }),
      this.contractRepo.find({ where: { chainId, isActive: true } }),
      this.transferRepo.find({
        where: tokenAddress
          ? { chainId, tokenAddress: tokenAddress.toLowerCase() }
          : { chainId },
        order: { blockNumber: 'DESC' },
        take: 2000,
      }),
      this.recoveryRepo.find({ where: { chainId } }),
    ]);

    const systemContracts = new Set(
      contracts.map((c) => c.address.toLowerCase()),
    );
    systemContracts.add(ethers.ZeroAddress.toLowerCase());

    const recoveredInto = new Map<string, string>();
    for (const r of recoveries) {
      recoveredInto.set(r.oldWallet.toLowerCase(), r.newWallet.toLowerCase());
    }

    const marketplaceAddr = this.resolveMarketplaceAddress();

    const items = await Promise.all(
      tokens.map(async (tok) => {
        const erc20 = new ethers.Contract(
          tok.address,
          ERC20_READ_ABI,
          provider,
        );
        const [name, symbol, decimals, totalSupply, marketplaceCustody] =
          await Promise.all([
            erc20.name().catch(() => tok.label),
            erc20.symbol().catch(() => null),
            erc20.decimals().catch(() => 18),
            erc20.totalSupply().catch(() => 0n),
            marketplaceAddr
              ? erc20.balanceOf(marketplaceAddr).catch(() => 0n)
              : Promise.resolve(0n),
          ]);

        const tokenTransfers = transfers.filter(
          (t) => t.tokenAddress.toLowerCase() === tok.address.toLowerCase(),
        );

        let mintedRaw = 0n;
        let burnedRaw = 0n;
        const balances = new Map<string, bigint>();
        const routes = new Map<
          string,
          { from: string; to: string; amountRaw: bigint; txCount: number }
        >();

        for (const t of tokenTransfers) {
          const amt = BigInt(t.amountRaw || '0');
          const from = t.fromAddress.toLowerCase();
          const to = t.toAddress.toLowerCase();

          if (t.isMint) mintedRaw += amt;
          if (t.isBurn) burnedRaw += amt;

          if (from !== ethers.ZeroAddress.toLowerCase()) {
            balances.set(from, (balances.get(from) ?? 0n) - amt);
          }
          if (to !== ethers.ZeroAddress.toLowerCase()) {
            balances.set(to, (balances.get(to) ?? 0n) + amt);
          }

          const routeKey = `${from}->${to}`;
          const prev = routes.get(routeKey) ?? {
            from,
            to,
            amountRaw: 0n,
            txCount: 0,
          };
          prev.amountRaw += amt;
          prev.txCount += 1;
          routes.set(routeKey, prev);
        }

        const scopedVaults = contracts.filter(
          (c) =>
            c.contractType === 'TreasuryVault' &&
            (!tok.productId || !c.productId || c.productId === tok.productId),
        );
        const vaultPool =
          scopedVaults.length > 0
            ? scopedVaults
            : contracts.filter((c) => c.contractType === 'TreasuryVault');

        const contractBalances = await Promise.all(
          contracts
            .filter((c) => c.contractType !== 'AssetToken')
            .map(async (c) => ({
              address: c.address,
              contractType: c.contractType,
              label: c.label,
              assetId: c.assetId ?? null,
              productId: c.productId ?? null,
              balanceRaw: BigInt(
                await erc20.balanceOf(c.address).catch(() => 0n),
              ).toString(),
            })),
        );

        const vaultCustodyRaw = (
          await Promise.all(
            vaultPool.map((v) => erc20.balanceOf(v.address).catch(() => 0n)),
          )
        ).reduce((acc, b) => acc + BigInt(b), 0n);

        const investorHolders = Array.from(balances.entries())
          .filter(([addr, bal]) => bal > 0n && !systemContracts.has(addr))
          .map(([address, balanceRaw]) => ({
            address,
            recoveredTo: recoveredInto.get(address) ?? null,
            balanceRaw: balanceRaw.toString(),
          }))
          .sort((a, b) =>
            BigInt(b.balanceRaw) > BigInt(a.balanceRaw) ? 1 : -1,
          );

        const topRoutes = Array.from(routes.values())
          .sort((a, b) => (b.amountRaw > a.amountRaw ? 1 : -1))
          .slice(0, 25)
          .map((r) => ({
            from: r.from,
            to: r.to,
            amountRaw: r.amountRaw.toString(),
            txCount: r.txCount,
          }));

        const totalSupplyBig = BigInt(totalSupply);
        const marketplaceBig = BigInt(marketplaceCustody);
        const lockedInSystem = vaultCustodyRaw + marketplaceBig;
        const estimatedFreeFloatRaw =
          totalSupplyBig > lockedInSystem
            ? totalSupplyBig - lockedInSystem
            : 0n;

        return {
          address: tok.address,
          assetId: tok.assetId ?? null,
          assetTitle: tok.assetTitle ?? null,
          productId: tok.productId ?? null,
          productName: tok.productName ?? null,
          name: String(name),
          symbol: symbol ? String(symbol) : null,
          decimals: Number(decimals),
          totalSupplyRaw: totalSupplyBig.toString(),
          mintedRaw: mintedRaw.toString(),
          burnedRaw: burnedRaw.toString(),
          vaultCustodyRaw: vaultCustodyRaw.toString(),
          marketplaceCustodyRaw: marketplaceBig.toString(),
          estimatedFreeFloatRaw: estimatedFreeFloatRaw.toString(),
          indexedInvestorCount: investorHolders.length,
          contractBalances,
          topHolders: investorHolders.slice(0, 25),
          topRoutes,
          provenance: this.buildProvenance({
            blockNumber: headBlock,
            source: 'hybrid',
            freshness: 'live',
            contractAddress: tok.address,
          }),
        };
      }),
    );

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'hybrid',
        freshness: 'live',
      }),
      items,
    };
  }

  async getTranches() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);
    const marketplaceAddr = this.resolveMarketplaceAddress();

    const [contracts, transfers, products] = await Promise.all([
      this.contractRepo.find({
        where: { chainId, isActive: true },
        order: { createdAt: 'DESC' },
      }),
      this.transferRepo.find({
        where: { chainId },
        take: 5000,
      }),
      this.dataSource
        .getRepository(InvestmentProduct)
        .find({ relations: ['asset'], order: { createdAt: 'ASC' } })
        .catch((err: unknown) => {
          this.logger.warn(
            `getTranches could not load InvestmentProduct relations: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as InvestmentProduct[];
        }),
    ]);

    const protocolContracts = contracts
      .filter((c) => PROTOCOL_CONTRACT_TYPES.has(c.contractType))
      .map((c) => ({
        address: c.address,
        contractType: c.contractType,
        label: c.label,
        source: c.source,
        deploymentBlock: c.deploymentBlock,
      }));

    const transfersByToken = new Map<
      string,
      { minted: bigint; burned: bigint; count: number }
    >();
    for (const t of transfers) {
      const key = t.tokenAddress.toLowerCase();
      const entry = transfersByToken.get(key) ?? {
        minted: 0n,
        burned: 0n,
        count: 0,
      };
      const amt = BigInt(t.amountRaw || '0');
      if (t.isMint) entry.minted += amt;
      if (t.isBurn) entry.burned += amt;
      entry.count += 1;
      transfersByToken.set(key, entry);
    }

    const contractByAddr = new Map<string, ChainTrackedContract>();
    for (const c of contracts) {
      contractByAddr.set(c.address.toLowerCase(), c);
    }

    interface TrancheBucket {
      productId: string | null;
      productName: string;
      symbol: string | null;
      tokenAddress: string | null;
      tokenLabel: string;
      vaults: Array<{ address: string; label: string }>;
      governance: Array<{ address: string; label: string }>;
      otherContracts: Array<{
        address: string;
        contractType: string;
        label: string;
      }>;
    }

    interface AssetBucket {
      assetId: string | null;
      assetTitle: string;
      tranches: Map<string, TrancheBucket>;
    }

    const assetMap = new Map<string, AssetBucket>();
    const claimedAddresses = new Set<string>();

    const ensureAsset = (
      assetId: string | null,
      assetTitle: string,
    ): AssetBucket => {
      const key = assetId || `title:${assetTitle.toLowerCase()}`;
      if (!assetMap.has(key)) {
        assetMap.set(key, {
          assetId,
          assetTitle,
          tranches: new Map(),
        });
      }
      return assetMap.get(key)!;
    };

    for (const p of products) {
      const assetId = p.asset?.id ?? null;
      const assetTitle = p.asset?.title || 'Unassigned Asset';
      const assetBucket = ensureAsset(assetId, assetTitle);

      const tokenAddr = this.normalizeAddr(p.tokenAddress);
      const vaultAddr = this.normalizeAddr(p.treasuryAddress);
      const govAddr = this.normalizeAddr(p.governanceAddress);

      for (const addr of [tokenAddr, vaultAddr, govAddr]) {
        if (addr) claimedAddresses.add(addr);
      }

      const prefix = p.symbol || p.productName || 'Tranche';
      const tokenContract = tokenAddr
        ? contractByAddr.get(tokenAddr)
        : undefined;
      const vaultContract = vaultAddr
        ? contractByAddr.get(vaultAddr)
        : undefined;
      const govContract = govAddr ? contractByAddr.get(govAddr) : undefined;

      assetBucket.tranches.set(p.id, {
        productId: p.id,
        productName: p.productName || prefix,
        symbol: p.symbol ?? null,
        tokenAddress: tokenAddr,
        tokenLabel: tokenContract?.label || `${prefix} Token`,
        vaults: vaultAddr
          ? [
              {
                address: vaultAddr,
                label: vaultContract?.label || `${prefix} Vault`,
              },
            ]
          : [],
        governance: govAddr
          ? [
              {
                address: govAddr,
                label: govContract?.label || `${prefix} Governance`,
              },
            ]
          : [],
        otherContracts: [],
      });
    }

    const unclaimed = contracts.filter(
      (c) =>
        !PROTOCOL_CONTRACT_TYPES.has(c.contractType) &&
        !claimedAddresses.has(c.address.toLowerCase()),
    );

    for (const c of unclaimed) {
      const assetBucket = ensureAsset(
        c.assetId ?? null,
        c.assetTitle || 'Unassigned / Legacy Asset',
      );
      const trancheKey = c.productId || c.address.toLowerCase();
      const trancheName = c.productName || c.label || c.address;

      if (!assetBucket.tranches.has(trancheKey)) {
        assetBucket.tranches.set(trancheKey, {
          productId: c.productId ?? null,
          productName: trancheName,
          symbol: null,
          tokenAddress: null,
          tokenLabel: c.label,
          vaults: [],
          governance: [],
          otherContracts: [],
        });
      }

      const bucket = assetBucket.tranches.get(trancheKey)!;
      if (c.contractType === 'AssetToken') {
        bucket.tokenAddress = c.address.toLowerCase();
        bucket.tokenLabel = c.label;
      } else if (c.contractType === 'TreasuryVault') {
        bucket.vaults.push({ address: c.address, label: c.label });
      } else if (c.contractType === 'PropertyGovernance') {
        bucket.governance.push({ address: c.address, label: c.label });
      } else {
        bucket.otherContracts.push({
          address: c.address,
          contractType: c.contractType,
          label: c.label,
        });
      }
    }

    const assets = await Promise.all(
      Array.from(assetMap.values()).map(async (assetGroup) => {
        const tranches = await Promise.all(
          Array.from(assetGroup.tranches.values()).map(async (tr) => {
            let tokenInfo: {
              address: string;
              name: string;
              symbol: string | null;
              decimals: number;
              totalSupplyRaw: string;
              mintedRaw: string;
              burnedRaw: string;
              transferCount: number;
              marketplaceCustodyRaw: string;
              vaultCustodyRaw: string;
              estimatedFreeFloatRaw: string;
            } | null = null;

            if (tr.tokenAddress) {
              const erc20 = new ethers.Contract(
                tr.tokenAddress,
                ERC20_READ_ABI,
                provider,
              );
              const [name, symbol, decimals, totalSupply, marketplaceCustody] =
                await Promise.all([
                  erc20.name().catch(() => tr.tokenLabel),
                  erc20.symbol().catch(() => tr.symbol),
                  erc20.decimals().catch(() => 18),
                  erc20.totalSupply().catch(() => 0n),
                  marketplaceAddr
                    ? erc20.balanceOf(marketplaceAddr).catch(() => 0n)
                    : Promise.resolve(0n),
                ]);

              const vaultBalances = await Promise.all(
                tr.vaults.map((v) =>
                  erc20.balanceOf(v.address).catch(() => 0n),
                ),
              );
              const vaultCustodyRaw = vaultBalances.reduce(
                (acc, b) => acc + BigInt(b),
                0n,
              );

              const tStats = transfersByToken.get(
                tr.tokenAddress.toLowerCase(),
              ) ?? {
                minted: 0n,
                burned: 0n,
                count: 0,
              };

              const totalSupplyBig = BigInt(totalSupply);
              const marketplaceBig = BigInt(marketplaceCustody);
              const locked = vaultCustodyRaw + marketplaceBig;
              const freeFloat =
                totalSupplyBig > locked ? totalSupplyBig - locked : 0n;

              tokenInfo = {
                address: tr.tokenAddress,
                name: String(name),
                symbol: symbol ? String(symbol) : tr.symbol,
                decimals: Number(decimals),
                totalSupplyRaw: totalSupplyBig.toString(),
                mintedRaw: tStats.minted.toString(),
                burnedRaw: tStats.burned.toString(),
                transferCount: tStats.count,
                marketplaceCustodyRaw: marketplaceBig.toString(),
                vaultCustodyRaw: vaultCustodyRaw.toString(),
                estimatedFreeFloatRaw: freeFloat.toString(),
              };
            }

            return {
              productId: tr.productId,
              productName: tr.productName,
              token: tokenInfo,
              vaults: tr.vaults,
              governance: tr.governance,
              otherContracts: tr.otherContracts,
            };
          }),
        );

        return {
          assetId: assetGroup.assetId,
          assetTitle: assetGroup.assetTitle,
          trancheCount: tranches.length,
          tranches,
        };
      }),
    );

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'hybrid',
        freshness: 'live',
      }),
      assetCount: assets.length,
      trancheCount: assets.reduce((sum, a) => sum + a.trancheCount, 0),
      assets,
      protocolContracts,
    };
  }

  async getContracts() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const [rows, tokenContracts] = await Promise.all([
      this.contractRepo.find({
        where: { chainId, isActive: true },
        order: { createdAt: 'DESC' },
      }),
      this.contractRepo.find({
        where: { chainId, contractType: 'AssetToken', isActive: true },
      }),
    ]);

    const tokenReaders = tokenContracts.map((tc) => ({
      address: tc.address,
      label: tc.label,
      contract: new ethers.Contract(tc.address, ERC20_READ_ABI, provider),
    }));

    const items = await Promise.all(
      rows.map(async (r) => {
        const [nativeBalanceWei, tokenBalances] = await Promise.all([
          provider
            .getBalance(r.address)
            .then((v) => v.toString())
            .catch(() => '0'),
          Promise.all(
            tokenReaders.map(async (tr) => {
              const [symbol, decimals, balance] = await Promise.all([
                tr.contract.symbol().catch(() => null),
                tr.contract.decimals().catch(() => 18),
                tr.contract.balanceOf(r.address).catch(() => 0n),
              ]);
              return {
                tokenAddress: tr.address,
                symbol: symbol ? String(symbol) : tr.label,
                decimals: Number(decimals),
                balanceRaw: BigInt(balance).toString(),
              };
            }),
          ),
        ]);

        return {
          address: r.address,
          contractType: r.contractType,
          label: r.label,
          source: r.source,
          assetId: r.assetId ?? null,
          assetTitle: r.assetTitle ?? null,
          productId: r.productId ?? null,
          productName: r.productName ?? null,
          deploymentBlock: r.deploymentBlock,
          isActive: r.isActive,
          nativeBalanceWei,
          tokenBalances,
        };
      }),
    );

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'rpc_direct',
        freshness: 'live',
      }),
      items,
    };
  }

  async getWallet(address: string) {
    const clean = String(address || '').trim();
    if (!ethers.isAddress(clean)) {
      return { valid: false, error: 'Invalid Ethereum address.' };
    }

    const checksum = ethers.getAddress(clean);
    const lower = checksum.toLowerCase();
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const [
      nativeBalanceWei,
      tokenContracts,
      products,
      listings,
      recoveries,
      recentTransfers,
      transferTokenRows,
    ] = await Promise.all([
      provider.getBalance(checksum).then((v) => v.toString()),
      this.contractRepo.find({
        where: { chainId, contractType: 'AssetToken', isActive: true },
      }),
      this.dataSource
        .getRepository(InvestmentProduct)
        .find({ relations: ['asset'] })
        .catch(() => [] as InvestmentProduct[]),
      this.listingRepo.find({
        where: { chainId },
        take: 500,
      }),
      this.recoveryRepo.find({
        where: [
          { chainId, oldWallet: lower },
          { chainId, newWallet: lower },
        ],
        order: { blockNumber: 'DESC' },
        take: 25,
      }),
      this.transferRepo.find({
        where: [
          { chainId, fromAddress: lower },
          { chainId, toAddress: lower },
        ],
        order: { blockNumber: 'DESC' },
        take: 25,
      }),
      this.transferRepo
        .createQueryBuilder('t')
        .select('DISTINCT LOWER(t.tokenAddress)', 'tokenAddress')
        .where('t.chainId = :chainId', { chainId })
        .andWhere(
          '(LOWER(t.fromAddress) = :addr OR LOWER(t.toAddress) = :addr)',
          {
            addr: lower,
          },
        )
        .getRawMany<{ tokenAddress: string }>(),
    ]);

    // Discover all candidate ERC-20 pod/token addresses from:
    // 1) chain_tracked_contracts (AssetToken)
    // 2) InvestmentProduct.tokenAddress (tranche pods)
    // 3) ChainMarketplaceListing.tokenAddress (secondary-market tokens)
    // 4) ChainTokenTransfer rows involving this wallet
    const discovered = new Map<
      string,
      {
        address: string;
        label?: string | null;
        productName?: string | null;
        assetTitle?: string | null;
      }
    >();

    for (const tc of tokenContracts) {
      const norm = this.normalizeAddr(tc.address);
      if (!norm) continue;
      discovered.set(norm, {
        address: norm,
        label: tc.label ?? null,
        productName: tc.productName ?? null,
        assetTitle: tc.assetTitle ?? null,
      });
    }

    for (const p of products) {
      const norm = this.normalizeAddr(p.tokenAddress);
      if (!norm) continue;
      const prev = discovered.get(norm);
      discovered.set(norm, {
        address: norm,
        label: prev?.label ?? p.symbol ?? p.productName ?? null,
        productName: prev?.productName ?? p.productName ?? null,
        assetTitle: prev?.assetTitle ?? p.asset?.title ?? null,
      });
    }

    for (const l of listings) {
      const norm = this.normalizeAddr(l.tokenAddress);
      if (!norm || discovered.has(norm)) continue;
      discovered.set(norm, { address: norm });
    }

    for (const row of transferTokenRows) {
      const norm = this.normalizeAddr(row.tokenAddress);
      if (!norm || discovered.has(norm)) continue;
      discovered.set(norm, { address: norm });
    }

    const tokenBalances = await Promise.all(
      Array.from(discovered.values()).map(async (meta) => {
        const erc20 = new ethers.Contract(
          meta.address,
          ERC20_READ_ABI,
          provider,
        );
        const [symbol, decimals, balance] = await Promise.all([
          erc20.symbol().catch(() => null),
          erc20.decimals().catch(() => 18),
          erc20.balanceOf(checksum).catch(() => 0n),
        ]);
        return {
          tokenAddress: meta.address,
          symbol: symbol ? String(symbol) : (meta.label ?? null),
          productName: meta.productName ?? null,
          assetTitle: meta.assetTitle ?? null,
          decimals: Number(decimals),
          balanceRaw: BigInt(balance).toString(),
        };
      }),
    );

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'hybrid',
        freshness: 'live',
        contractAddress: checksum,
      }),
      address: checksum,
      nativeBalanceWei,
      tokenBalances,
      recoveries,
      recentTransfers,
    };
  }

  async getMarketplaceListings() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const marketplaceAddress = this.resolveMarketplaceAddress();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const indexed = await this.listingRepo.find({
      where: { chainId },
      order: { updatedAt: 'DESC' },
      take: 100,
    });

    const contract = marketplaceAddress
      ? new ethers.Contract(marketplaceAddress, MARKETPLACE_READ_ABI, provider)
      : null;

    const items = await Promise.all(
      indexed.map(async (row) => {
        const live = contract
          ? await contract.getListing(row.listingId).catch(() => null)
          : null;

        const onChainAmountRaw =
          live?.amount !== undefined ? BigInt(live.amount).toString() : null;
        const fallbackActive = row.lastEventType === 'CREATED';
        const isActive =
          live?.active !== undefined ? Boolean(live.active) : fallbackActive;

        return {
          listingId: row.listingId,
          seller: live?.seller ?? row.seller,
          tokenAddress: live?.token ?? row.tokenAddress,
          paymentToken: live?.paymentToken ?? row.paymentToken,
          initialAmountRaw: row.initialAmountRaw,
          onChainAmountRaw,
          pricePerUnitRaw:
            live?.pricePerUnit !== undefined
              ? BigInt(live.pricePerUnit).toString()
              : row.pricePerUnitRaw,
          active: isActive,
          lastEventType: row.lastEventType,
          lastTxHash: row.lastTxHash,
          lastBlockNumber: row.lastBlockNumber,
        };
      }),
    );

    let activeListingsCount = 0;
    let sumActiveListingAmountRaw = 0n;
    for (const item of items) {
      if (item.active) {
        activeListingsCount += 1;
        sumActiveListingAmountRaw += BigInt(
          item.onChainAmountRaw ?? item.initialAmountRaw ?? '0',
        );
      }
    }

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'hybrid',
        freshness: 'live',
        contractAddress: marketplaceAddress,
      }),
      marketplaceAddress,
      activeListingsCount,
      sumActiveListingAmountRaw: sumActiveListingAmountRaw.toString(),
      items,
    };
  }

  async getHealth() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const startedAt = Date.now();

    let rpcReachable = false;
    let rpcLatencyMs: number | null = null;
    let headBlock: number | null = null;
    let errorMessage: string | null = null;

    try {
      headBlock = await provider.getBlockNumber();
      rpcLatencyMs = Date.now() - startedAt;
      rpcReachable = true;
    } catch (err: unknown) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    const checkpoints = await this.checkpointRepo.find({
      where: { chainId },
      order: { updatedAt: 'DESC' },
    });

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'rpc_direct',
        freshness: rpcReachable ? 'live' : 'error',
        errorMessage,
      }),
      rpcReachable,
      rpcLatencyMs,
      checkpoints: checkpoints.map((cp) => {
        const indexedNum = Number(cp.lastIndexedBlock || 0);
        const lagBlocks =
          headBlock !== null && headBlock >= indexedNum
            ? headBlock - indexedNum
            : 0;
        return {
          scopeKey: cp.scopeKey,
          lastIndexedBlock: cp.lastIndexedBlock,
          lastObservedBlock: cp.lastObservedBlock,
          lagBlocks,
          status: cp.status,
          lastError: cp.lastError,
          lastRunAt: cp.lastRunAt,
        };
      }),
    };
  }

  async getReconciliation() {
    const chainId = this.blockchainService.getChainId();
    const provider = this.blockchainService.getReadOnlyProvider();
    const headBlock = await provider.getBlockNumber().catch(() => null);

    const items = await this.reconciliationRepo.find({
      where: { chainId },
      order: { comparedAt: 'DESC' },
      take: 100,
    });

    return {
      provenance: this.buildProvenance({
        blockNumber: headBlock,
        source: 'indexed_event',
        freshness: 'live',
      }),
      items,
    };
  }
}
