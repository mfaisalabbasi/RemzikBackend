import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TokenizationService } from './tokenization.service';
import { TokenizationController } from './tokenization.controller';
import { AssetToken } from './entities/asset-token.entity';
import { Asset } from '../asset/asset.entity';
import { InvestmentProduct } from '../asset/investment-product.entity';
import { TradeModule } from 'src/secondary-market/trade/trade.module';
import { BlockchainModule } from 'src/blockchain/blockchain.module';
import { GovernanceModule } from 'src/governance/governance.module';
import { OrganizationModule } from 'src/organization/organization.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([AssetToken, Asset, InvestmentProduct]),
    TradeModule,
    BlockchainModule,
    OrganizationModule,
    forwardRef(() => GovernanceModule), // ✅ Governance module added here
  ],
  providers: [TokenizationService],
  controllers: [TokenizationController],
  exports: [TokenizationService],
})
export class TokenizationModule {}
