import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';

// Core & Domain Modules
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { NotificationsModule } from './notifications/notifications.module';
import { UserModule } from './user/user.module';
import { AuthModule } from './auth/auth.module';
import { PartnerModule } from './partner/partner.module';
import { OrganizationModule } from './organization/organization.module';
import { AssetModule } from './asset/asset.module';
import { InvestmentModule } from './investment/investment.module';
import { KycModule } from './kyc/kyc.module';
import { InvestorModule } from './investor/investor.module';
import { DocumentModule } from './document/document.module';
import { AdminModule } from './admin/admin.module';
import { TokenizationModule } from './tokenization/tokenization.module';
import { OwnershipModule } from './ownership/ownership.module';
import { WalletModule } from './wallet/wallet.module';
import { LedgerModule } from './ledger/ledger.module';
import { SecondaryMarketModule } from './secondary-market/secondary-market.module';
import { DistributionModule } from './distribution/distribution.module';
import { StorageModule } from './storage/storage.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AuditModule } from './audit/audit.module';
import { BroadcastModule } from './broadcast/broadcast.module';
import { FinanceModule } from './finance/finance.module';
import { DisputeModule } from './dispute/dispute.module';
import { BlockchainModule } from './blockchain/blockchain.module';
import { GovernanceModule } from './governance/governance.module';
import { RecoveryModule } from './Recovery/recovery.module';
import { IndexerModule } from './blockchain/indexer/indexer.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { BlockchainIntelligenceModule } from './blockchain/intelligence/blockchain-intelligence.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot({ global: true }),
    ScheduleModule.forRoot(),

    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const isProd = config.get<string>('NODE_ENV') === 'production';
        const sslEnabled = config.get<string>('DB_SSL') === 'true' || isProd;

        // Local setup (kept commented for reference):
        // return {
        //   type: 'postgres',
        //   host: config.get<string>('DB_HOST'),
        //   port: Number(config.get<number>('DB_PORT')) || 5432,
        //   username: config.get<string>('DB_USER'),
        //   password: config.get<string>('DB_PASSWORD'),
        //   database: config.get<string>('DB_NAME'),
        //   autoLoadEntities: true,
        //   synchronize: config.get<string>('NODE_ENV') !== 'production',
        // };

        return {
          type: 'postgres',
          host: config.get<string>('DB_HOST'),
          port: Number(config.get<number>('DB_PORT')) || 5432,
          username: config.get<string>('DB_USER'),
          password: config.get<string>('DB_PASSWORD'),
          database: config.get<string>('DB_NAME'),
          autoLoadEntities: true,
          synchronize: true,
          ssl: sslEnabled ? { rejectUnauthorized: false } : false,
          extra: {
            max: Number(config.get<string>('DB_POOL_MAX')) || 20,
            connectionTimeoutMillis: 10000,
          },
        };
      },
    }),

    UserModule,
    AnalyticsModule,
    AuthModule,
    PartnerModule,
    OrganizationModule,
    AssetModule,
    InvestmentModule,
    KycModule,
    InvestorModule,
    DocumentModule,
    AdminModule,
    TokenizationModule,
    OwnershipModule,
    WalletModule,
    LedgerModule,
    SecondaryMarketModule,
    DistributionModule,
    NotificationsModule,
    StorageModule,
    AuditModule,
    BroadcastModule,
    FinanceModule,
    DisputeModule,
    BlockchainModule,
    GovernanceModule,
    RecoveryModule,
    IndexerModule,
    IntelligenceModule,
    BlockchainIntelligenceModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
