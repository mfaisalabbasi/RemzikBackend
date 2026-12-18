import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { IndexerRouter } from './indexer.router';
import { ChainEventLog } from '../chain-event-log.entity';
import { BlockchainService } from '../blockchain.service';
import { InvestmentProduct } from '../../asset/investment-product.entity';
import { ethers } from 'ethers';

@Injectable()
export class IndexerService implements OnModuleInit {
  private readonly logger = new Logger(IndexerService.name);
  private isRunning = false;
  private readonly provider: ethers.JsonRpcProvider;
  private readonly MAX_BLOCK_RANGE = 2000;

  constructor(
    private readonly dataSource: DataSource,
    private readonly indexerRouter: IndexerRouter,
    private readonly blockchainService: BlockchainService,
  ) {
    this.provider = this.blockchainService.getProvider();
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
    this.logger.log('Remzik Background Indexer Service Started.');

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

  private async pollNewBlocks() {
    const latestBlock = await this.provider.getBlockNumber();

    const eventRepo = this.dataSource.getRepository(ChainEventLog);

    const lastLogs = await eventRepo.find({
      order: { blockNumber: 'DESC' },
      take: 1,
    });
    const lastLog = lastLogs.length > 0 ? lastLogs[0] : null;

    const calculatedStart = lastLog
      ? Number(lastLog.blockNumber) + 1
      : Number(process.env.START_BLOCK || latestBlock - 50);

    const startBlock = Math.max(
      0,
      Number.isNaN(calculatedStart) ? 0 : calculatedStart,
    );

    if (startBlock > latestBlock) {
      return;
    }

    const toBlock = Math.min(latestBlock, startBlock + this.MAX_BLOCK_RANGE);

    const registryAddress = this.blockchainService.getRegistryAddress();
    const factoryAddress = this.blockchainService.getFactoryAddress();
    const marketplaceAddress = this.blockchainService.getMarketplaceAddress?.();
    const yieldNotaryAddress = process.env.YIELD_NOTARY_ADDRESS;

    const productRepo = this.dataSource.getRepository(InvestmentProduct);
    const activeProducts = await productRepo.find({
      select: ['tokenAddress', 'treasuryAddress', 'governanceAddress'],
    });

    const contractLabels: Record<string, string> = {};
    const trackedAddresses: string[] = [];

    const trackAddress = (addr: string | null | undefined, label: string) => {
      if (addr && ethers.isAddress(addr)) {
        const lower = addr.toLowerCase();
        contractLabels[lower] = label;
        if (!trackedAddresses.includes(addr)) {
          trackedAddresses.push(addr);
        }
      }
    };

    trackAddress(registryAddress, 'IdentityRegistry');
    trackAddress(factoryAddress, 'AssetFactory');
    trackAddress(marketplaceAddress, 'Marketplace');
    trackAddress(yieldNotaryAddress, 'YieldNotary');

    activeProducts.forEach((p) => {
      trackAddress(p.tokenAddress, 'AssetToken');
      trackAddress(p.treasuryAddress, 'TreasuryVault');
      trackAddress(p.governanceAddress, 'PropertyGovernance');
    });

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
      );

      this.logger.log(
        `Processing log: ${routedEventName} from ${log.address} at block ${log.blockNumber}`,
      );

      const matchedContractName =
        contractLabels[log.address.toLowerCase()] || 'SmartContract';

      await eventRepo.save({
        txHash: log.transactionHash,
        eventName: routedEventName,
        contractName: matchedContractName,
        blockNumber: log.blockNumber,
        logIndex: log.index,
        eventData: {
          contractName: matchedContractName,
          topics: [...log.topics],
          data: log.data,
          address: log.address,
        },
      });
    }

    if (toBlock < latestBlock) {
      this.logger.log(
        `Catching up blocks: processed up to ${toBlock}/${latestBlock}`,
      );
    }
  }
}
