import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Asset } from './asset.entity';
import { AssetService } from './asset.service';
import { AssetController } from './asset.controller';
import { InvestmentProduct } from './investment-product.entity';
import { InvestmentProductService } from './investment-product.service';
import { InvestmentProductController } from './investment-product.controller';

import { PartnerProfile } from '../partner/partner.entity';
import { KycProfile } from '../kyc/kyc.entity';
import { StorageModule } from '../../src/storage/storage.module';
import { OrganizationModule } from 'src/organization/organization.module';
import { Investment } from 'src/investment/investment.entity';
import { User } from 'src/user/user.entity';
import { AssetIncome } from './asset-income.entity';
import { IncomeController } from './income.controller';
import { IncomeService } from './income.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Asset,
      InvestmentProduct,
      PartnerProfile,
      KycProfile,
      Investment,
      User,
      AssetIncome,
    ]),
    StorageModule,
    OrganizationModule,
  ],
  providers: [AssetService, InvestmentProductService, IncomeService],
  controllers: [AssetController, InvestmentProductController, IncomeController],
  exports: [
    AssetService,
    InvestmentProductService,
    IncomeService,
    TypeOrmModule,
  ],
})
export class AssetModule {}
