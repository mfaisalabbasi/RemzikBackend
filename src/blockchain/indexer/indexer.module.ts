import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IndexerService } from './indexer.service';
import { IndexerRouter } from './indexer.router';
import { IdentityEventHandler } from './handlers/identity.handler';
import { AssetEventHandler } from './handlers/asset.handler';
import { InvestmentHandler } from './handlers/investment.handler';
import { GovernanceHandler } from './handlers/governance.handler';
import { MarketplaceHandler } from './handlers/marketplace.handler';
import { YieldHandler } from './handlers/yield.handler';
import { ChainEventLog } from '../chain-event-log.entity';
import { ChainIndexerCheckpoint } from '../entities/chain-indexer-checkpoint.entity';
import { ChainTrackedContract } from '../entities/chain-tracked-contract.entity';
import { ChainTokenTransfer } from '../entities/chain-token-transfer.entity';
import { ChainWalletRecovery } from '../entities/chain-wallet-recovery.entity';
import { ChainMarketplaceListing } from '../entities/chain-marketplace-listing.entity';
import { ChainReconciliationFinding } from '../entities/chain-reconciliation-finding.entity';
import { User } from '../../../src/user/user.entity';
import { Asset } from '../../asset/asset.entity';
import { AssetToken } from '../../tokenization/entities/asset-token.entity';
import { Investment } from '../../investment/investment.entity';
import { SettlementEffect } from '../../investment/settlement-effect.entity';
import { InvestorProfile } from '../../investor/investor.entity';
import { GovernanceProposal } from '../../governance/governance.entity';
import { Distribution } from '../../distribution/distribution.entity';
import { OwnershipModule } from '../../ownership/ownership.module';
import { BlockchainModule } from '../blockchain.module';
import { TradeModule } from '../../secondary-market/trade/trade.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ChainEventLog,
      ChainIndexerCheckpoint,
      ChainTrackedContract,
      ChainTokenTransfer,
      ChainWalletRecovery,
      ChainMarketplaceListing,
      ChainReconciliationFinding,
      User,
      Asset,
      AssetToken,
      Investment,
      SettlementEffect,
      InvestorProfile,
      GovernanceProposal,
      Distribution,
    ]),
    OwnershipModule,
    BlockchainModule,
    TradeModule,
  ],
  providers: [
    IndexerService,
    IndexerRouter,
    IdentityEventHandler,
    AssetEventHandler,
    InvestmentHandler,
    GovernanceHandler,
    MarketplaceHandler,
    YieldHandler,
  ],
  exports: [IndexerService],
})
export class IndexerModule {}
