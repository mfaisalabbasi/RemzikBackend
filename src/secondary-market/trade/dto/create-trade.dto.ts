import {
  IsString,
  IsNumber,
  IsPositive,
  IsOptional,
  IsUUID,
  IsEnum,
  Matches,
  MaxLength,
} from 'class-validator';
import { SettlementMode } from '../trade.entity';

export class CreateTradeDto {
  @IsString()
  assetId: string;

  @IsOptional()
  @IsString()
  productId?: string;

  @IsNumber()
  @IsPositive()
  units: number;

  @IsNumber()
  @IsPositive()
  pricePerUnit: number;
}

export class ExecuteTradeDto {
  @IsString()
  tradeId: string;
}

export class CreateTradeIntentDto {
  @IsUUID()
  listingId: string;

  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsEnum(SettlementMode)
  settlementMode?: SettlementMode;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}

export class SubmitTradeTxDto {
  @IsString()
  @Matches(/^0x[a-fA-F0-9]{64}$/, {
    message: 'txHash must be a valid 32-byte hex transaction hash.',
  })
  txHash: string;
}

export class ExecuteListingTradeDto {
  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsEnum(SettlementMode)
  settlementMode?: SettlementMode;

  @IsOptional()
  @IsString()
  @Matches(/^0x[a-fA-F0-9]{64}$/, {
    message: 'txHash must be a valid 32-byte hex transaction hash.',
  })
  txHash?: string;
}
