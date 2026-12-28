// trade-lock.module.ts
import { Module } from '@nestjs/common';
import { TradeLockService } from './trade-lock.service';

@Module({
  providers: [TradeLockService],
  exports: [TradeLockService],
})
export class TradeLockModule {}
