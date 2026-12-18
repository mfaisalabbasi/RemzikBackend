import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule, type JwtSignOptions } from '@nestjs/jwt';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { User } from './user.entity';
import { UserService } from './user.service';
import { UserController } from './user.controller';

import { PartnerModule } from '../partner/partner.module';
import { InvestorModule } from '../investor/investor.module';
import { StorageModule } from '../storage/storage.module';
import { WalletModule } from 'src/wallet/wallet.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([User]),
    forwardRef(() => AuthModule),

    PartnerModule,
    InvestorModule,
    StorageModule,
    WalletModule,

    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => {
        const expiresIn = (configService.get<string>('JWT_EXPIRES_IN') ||
          '1h') as JwtSignOptions['expiresIn'];
        return {
          secret: configService.get<string>('JWT_SECRET') || '',
          signOptions: {
            expiresIn,
          },
        };
      },
    }),
  ],
  providers: [UserService],
  controllers: [UserController],
  exports: [UserService, JwtModule],
})
export class UserModule {}
