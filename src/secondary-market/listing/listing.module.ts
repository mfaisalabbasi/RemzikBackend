import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SecondaryMarketListing } from './listing.entity';
import { ListingService } from './listing.service';
import { ListingController } from './listing.controller';
import { OwnershipModule } from '../../ownership/ownership.module';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { User } from 'src/user/user.entity';
import { AuditModule } from 'src/audit/audit.module';
import { BlockchainModule } from 'src/blockchain/blockchain.module';
import { NotificationsModule } from 'src/notifications/notifications.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      SecondaryMarketListing,
      Asset,
      InvestmentProduct,
      User,
    ]),
    forwardRef(() => OwnershipModule),
    AuditModule,
    BlockchainModule,
    NotificationsModule,
  ],
  providers: [ListingService],
  controllers: [ListingController],
  exports: [ListingService],
})
export class ListingModule {}
