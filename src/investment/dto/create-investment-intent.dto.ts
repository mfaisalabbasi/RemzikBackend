// create-investment-intent.dto.ts
import {
  IsEnum,
  IsEthereumAddress,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsUUID,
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

  @IsEthereumAddress()
  @IsNotEmpty()
  walletAddress!: string;
}
