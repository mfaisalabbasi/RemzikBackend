import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { ethers } from 'ethers';
import { IndexerRouter } from './indexer.router';
import { ChainEventLog } from '../chain-event-log.entity';
import { ChainIndexerCheckpoint } from '../entities/chain-indexer-checkpoint.entity';
import { ChainTrackedContract } from '../entities/chain-tracked-contract.entity';
import { BlockchainService } from '../blockchain.service';
import { InvestmentProduct } from '../../asset/investment-product.entity';

interface TrackedContractSeed {
  checksum: string;
  lower: string;
  contractType: string;
  label: string;
  source: string;
  assetId: string | null;
  assetTitle: string | null;
  productId: string | null;
  productName: string | null;
}

@Injectable()
export class IndexerService implements OnModuleInit {
  private readonly logger = new Logger(IndexerService.name);
  private isRunning = false;
  private readonly provider: ethers.JsonRpcProvider;
  private readonly chainId: number;
  private readonly MAX_BLOCK_RANGE = 2000;
  private readonly SCOPE_KEY = 'global';

  constructor(
    private readonly dataSource: DataSource,
    private readonly indexerRouter: IndexerRouter,
    private readonly blockchainService: BlockchainService,
  ) {
    this.provider = this.blockchainService.getProvider();
    this.chainId = this.blockchainService.getChainId();
  }

  private formatError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  onModuleInit() {
    if (process.env.ENABLE_INDEXER === 'false') {
      this.logger.warn('IndexerService paused via ENABLE_INDEXER=false');
      return;
    }

    void this.startListening();
  }

  private async startListening() {
    this.isRunning = true;
    this.logger.log(
      `Remzik Background Indexer Service Started (chainId=${this.chainId}).`,
    );

    while (this.isRunning) {
      try {
        await this.pollNewBlocks();
      } catch (error: unknown) {
        this.logger.error(
          `Error in indexer polling loop: ${this.formatError(error)}`,
        );
      }

      await new Promise((resolve) => setTimeout(resolve, 6000));
    }
  }

  private async syncTrackedContracts(
    contractRepo: Repository<ChainTrackedContract>,
  ): Promise<Array<{ address: string; label: string }>> {
    const labelMap = new Map<string, { address: string; label: string }>();
    const seeds: TrackedContractSeed[] = [];

    const addContract = (
      addr: string | null | undefined,
      contractType: string,
      label: string,
      source: string,
      meta?: {
        assetId?: string | null;
        assetTitle?: string | null;
        productId?: string | null;
        productName?: string | null;
      },
    ) => {
      if (!addr || !ethers.isAddress(addr)) return;
      const checksum = ethers.getAddress(addr);
      const lower = checksum.toLowerCase();
      if (!labelMap.has(lower)) {
        labelMap.set(lower, { address: checksum, label });
      }
      seeds.push({
        checksum,
        lower,
        contractType,
        label,
        source,
        assetId: meta?.assetId ?? null,
        assetTitle: meta?.assetTitle ?? null,
        productId: meta?.productId ?? null,
        productName: meta?.productName ?? null,
      });
    };

    addContract(
      this.blockchainService.getRegistryAddress(),
      'IdentityRegistry',
      'IdentityRegistry',
      'env',
    );
    addContract(
      this.blockchainService.getFactoryAddress(),
      'AssetFactory',
      'AssetFactory',
      'env',
    );
    addContract(
      this.blockchainService.getMarketplaceAddress?.(),
      'Marketplace',
      'Marketplace',
      'env',
    );
    addContract(
      this.blockchainService.getYieldNotaryAddress?.(),
      'YieldNotary',
      'YieldNotary',
      'env',
    );
    addContract(
      this.blockchainService.getRecoveryManagerAddress?.(),
      'RecoveryManager',
      'RecoveryManager',
      'env',
    );
    addContract(
      this.blockchainService.getPriceOracleAddress?.(),
      'PriceOracle',
      'PriceOracle',
      'env',
    );

    try {
      const productRepo = this.dataSource.getRepository(InvestmentProduct);
      const activeProducts = await productRepo.find({
        relations: ['asset'],
      });

      for (const p of activeProducts) {
        const prefix = p.symbol || p.productName || 'Tranche';
        const meta = {
          assetId: p.asset?.id ?? null,
          assetTitle: p.asset?.title ?? null,
          productId: p.id,
          productName: p.productName ?? null,
        };

        addContract(
          p.tokenAddress,
          'AssetToken',
          `${prefix} Token`,
          'web2_seed',
          meta,
        );
        addContract(
          p.treasuryAddress,
          'TreasuryVault',
          `${prefix} Vault`,
          'web2_seed',
          meta,
        );
        addContract(
          p.governanceAddress,
          'PropertyGovernance',
          `${prefix} Governance`,
          'web2_seed',
          meta,
        );
      }
    } catch {
      // Keep running even if Web2 product table is temporarily unavailable
    }

    const persisted = await contractRepo.find({
      where: { chainId: this.chainId, isActive: true },
    });
    for (const row of persisted) {
      const lower = row.address.toLowerCase();
      if (!labelMap.has(lower)) {
        labelMap.set(lower, { address: row.address, label: row.label });
      }
    }

    for (const s of seeds) {
      const existing = await contractRepo.findOne({
        where: { chainId: this.chainId, address: s.lower },
      });
      if (!existing) {
        await contractRepo.save(
          contractRepo.create({
            chainId: this.chainId,
            address: s.lower,
            contractType: s.contractType,
            label: s.label,
            source: s.source,
            assetId: s.assetId,
            assetTitle: s.assetTitle,
            productId: s.productId,
            productName: s.productName,
            isActive: true,
          }),
        );
      } else if (
        (!existing.assetId && s.assetId) ||
        (!existing.productId && s.productId) ||
        (!existing.assetTitle && s.assetTitle) ||
        (!existing.productName && s.productName)
      ) {
        existing.assetId = existing.assetId ?? s.assetId;
        existing.assetTitle = existing.assetTitle ?? s.assetTitle;
        existing.productId = existing.productId ?? s.productId;
        existing.productName = existing.productName ?? s.productName;
        if (s.source === 'web2_seed' && s.label) {
          existing.label = s.label;
        }
        await contractRepo.save(existing);
      }
    }

    return Array.from(labelMap.values());
  }

  private async pollNewBlocks() {
    const latestBlock = await this.provider.getBlockNumber();
    const checkpointRepo = this.dataSource.getRepository(
      ChainIndexerCheckpoint,
    );
    const contractRepo = this.dataSource.getRepository(ChainTrackedContract);
    const eventRepo = this.dataSource.getRepository(ChainEventLog);

    let checkpoint = await checkpointRepo.findOne({
      where: { chainId: this.chainId, scopeKey: this.SCOPE_KEY },
    });

    if (!checkpoint) {
      const lastLogs = await eventRepo.find({
        order: { blockNumber: 'DESC' },
        take: 1,
      });
      const initialBlock = lastLogs.length
        ? Number(lastLogs[0].blockNumber)
        : Math.max(
            0,
            Number(process.env.START_BLOCK ?? Math.max(0, latestBlock - 50)),
          );

      checkpoint = await checkpointRepo.save(
        checkpointRepo.create({
          chainId: this.chainId,
          scopeKey: this.SCOPE_KEY,
          lastIndexedBlock: String(Math.max(0, initialBlock - 1)),
          lastObservedBlock: String(latestBlock),
          status: 'RUNNING',
          lastRunAt: new Date(),
        }),
      );
    }

    const startBlock = Math.max(0, Number(checkpoint.lastIndexedBlock) + 1);
    checkpoint.lastObservedBlock = String(latestBlock);

    if (startBlock > latestBlock) {
      checkpoint.status = 'SYNCED';
      checkpoint.lastError = null;
      checkpoint.lastRunAt = new Date();
      await checkpointRepo.save(checkpoint);
      return;
    }

    const toBlock = Math.min(
      latestBlock,
      startBlock + this.MAX_BLOCK_RANGE - 1,
    );
    const tracked = await this.syncTrackedContracts(contractRepo);
    const contractLabels: Record<string, string> = {};
    const trackedAddresses: string[] = [];

    for (const item of tracked) {
      contractLabels[item.address.toLowerCase()] = item.label;
      trackedAddresses.push(item.address);
    }

    const logs =
      trackedAddresses.length > 0
        ? await this.provider.getLogs({
            fromBlock: startBlock,
            toBlock,
            address: trackedAddresses,
          })
        : [];

    for (const log of logs) {
      const alreadyProcessed = await eventRepo.findOne({
        where: {
          txHash: log.transactionHash,
          logIndex: log.index,
        },
      });
      if (alreadyProcessed) continue;

      const routedEventName: string = await this.indexerRouter.routeEvent(
        log.address,
        [...log.topics],
        log.data,
        log.transactionHash,
        log.blockNumber,
        log.index,
        this.chainId,
      );

      const matchedContractName =
        contractLabels[log.address.toLowerCase()] || 'SmartContract';

      await eventRepo.save({
        chainId: this.chainId,
        txHash: log.transactionHash,
        eventName: routedEventName,
        contractName: matchedContractName,
        blockHash: log.blockHash ?? null,
        blockNumber: log.blockNumber,
        logIndex: log.index,
        eventData: {
          chainId: this.chainId,
          contractName: matchedContractName,
          topics: [...log.topics],
          data: log.data,
          address: log.address,
          blockHash: log.blockHash ?? null,
        },
      });
    }

    const headBlock = await this.provider.getBlock(toBlock).catch(() => null);
    checkpoint.lastIndexedBlock = String(toBlock);
    checkpoint.lastBlockHash = headBlock?.hash ?? null;
    checkpoint.status = toBlock < latestBlock ? 'CATCHING_UP' : 'SYNCED';
    checkpoint.lastError = null;
    checkpoint.lastRunAt = new Date();
    await checkpointRepo.save(checkpoint);

    if (toBlock < latestBlock) {
      this.logger.log(
        `Catching up blocks: processed up to ${toBlock}/${latestBlock}`,
      );
    }
  }
}
