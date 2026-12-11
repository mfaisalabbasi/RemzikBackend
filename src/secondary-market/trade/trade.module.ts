import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Trade } from './trade.entity';
import { SecondaryMarketListing } from '../listing/listing.entity';
import { TradeService } from './trade.service';
import { TradeController } from './trade.controller';
import { ListingModule } from '../listing/listing.module';
import { WalletModule } from '../../wallet/wallet.module';
import { OwnershipModule } from '../../ownership/ownership.module';
import { LedgerModule } from '../../ledger/ledger.module';
import { TradeLockModule } from './trade-lock.module';
import { User } from 'src/user/user.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { OrganizationModule } from 'src/organization/organization.module';
import { EscrowModule } from 'src/escrow/escrow.module';
import { OracleService } from './oracle.service';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Trade,
      SecondaryMarketListing,
      User,
      KycProfile,
      PartnerProfile,
      Asset,
      InvestmentProduct,
    ]),
    ListingModule,
    WalletModule,
    OwnershipModule,
    LedgerModule,
    TradeLockModule,
    OrganizationModule,
    EscrowModule,
  ],
  providers: [TradeService, OracleService],
  controllers: [TradeController],
  exports: [TradeService, OracleService],
})
export class TradeModule {}
