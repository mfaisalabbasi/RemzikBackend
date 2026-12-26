import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BlockchainModule } from '../blockchain.module';
import { ChainIndexerCheckpoint } from '../entities/chain-indexer-checkpoint.entity';
import { ChainTrackedContract } from '../entities/chain-tracked-contract.entity';
import { ChainTokenTransfer } from '../entities/chain-token-transfer.entity';
import { ChainWalletRecovery } from '../entities/chain-wallet-recovery.entity';
import { ChainMarketplaceListing } from '../entities/chain-marketplace-listing.entity';
import { ChainReconciliationFinding } from '../entities/chain-reconciliation-finding.entity';
import { BlockchainIntelligenceService } from './blockchain-intelligence.service';
import { BlockchainIntelligenceController } from './blockchain-intelligence.controller';

@Module({
  imports: [
    BlockchainModule,
    TypeOrmModule.forFeature([
      ChainIndexerCheckpoint,
      ChainTrackedContract,
      ChainTokenTransfer,
      ChainWalletRecovery,
      ChainMarketplaceListing,
      ChainReconciliationFinding,
    ]),
  ],
  controllers: [BlockchainIntelligenceController],
  providers: [BlockchainIntelligenceService],
  exports: [BlockchainIntelligenceService],
})
export class BlockchainIntelligenceModule {}
