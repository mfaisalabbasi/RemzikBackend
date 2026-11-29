import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DistributionService } from './distribution.service';
import { DistributionController } from './distribution.controller';
import { Distribution } from './distribution.entity';
import { Ownership } from '../ownership/ownership.entity';
import { Investment } from 'src/investment/investment.entity';
import { AssetIncome } from 'src/asset/asset-income.entity';
import { WalletModule } from 'src/wallet/wallet.module';
import { OrganizationModule } from 'src/organization/organization.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Distribution,
      Ownership,
      Investment,
      AssetIncome,
    ]),
    WalletModule,
    OrganizationModule,
  ],
  controllers: [DistributionController],
  providers: [DistributionService],
  exports: [
    DistributionService,
    TypeOrmModule.forFeature([Distribution]), // 👈 exports repository if other modules need it directly
  ],
})
export class DistributionModule {}
