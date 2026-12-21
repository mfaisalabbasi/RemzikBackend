import {
  IsEnum,
  IsEthereumAddress,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import { SettlementMode } from './create-investment.dto';

export class CreateInvestmentIntentDto {
  @IsUUID()
  @IsNotEmpty()
  assetId!: string;

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount!: number;

  @IsEnum(SettlementMode)
  settlementMode!: SettlementMode;

  @IsOptional()
  @IsEthereumAddress()
  walletAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}
