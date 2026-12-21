import { Module, Global, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BlockchainService } from './blockchain.service';
import { ChainEventLog } from './chain-event-log.entity';
import { AdminTransaction } from './admin-transaction.entity';
import { GovernanceModule } from 'src/governance/governance.module';

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([ChainEventLog, AdminTransaction]),
    forwardRef(() => GovernanceModule),
  ],
  providers: [BlockchainService],
  exports: [BlockchainService],
})
export class BlockchainModule {}
