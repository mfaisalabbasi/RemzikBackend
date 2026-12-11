import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SecondaryMarketListing } from './listing.entity';
import { ListingService } from './listing.service';
import { ListingController } from './listing.controller';
import { OwnershipModule } from '../../ownership/ownership.module';
import { Asset } from 'src/asset/asset.entity';
import { InvestmentProduct } from 'src/asset/investment-product.entity';
import { User } from 'src/user/user.entity';
import { KycProfile } from 'src/kyc/kyc.entity';
import { PartnerProfile } from 'src/partner/partner.entity';
import { OrganizationModule } from 'src/organization/organization.module';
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
      KycProfile,
      PartnerProfile,
    ]),
    forwardRef(() => OwnershipModule),
    OrganizationModule,
    AuditModule,
    BlockchainModule,
    NotificationsModule,
  ],
  providers: [ListingService],
  controllers: [ListingController],
  exports: [ListingService],
})
export class ListingModule {}
