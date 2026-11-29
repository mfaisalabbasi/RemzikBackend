// create-investment.dto.ts
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';

export enum SettlementMode {
  OFF_CHAIN = 'OFF_CHAIN',
  ON_CHAIN = 'ON_CHAIN',
}

export class CreateInvestmentDto {
  @IsUUID()
  @IsNotEmpty()
  assetId!: string;

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  amount!: number;

  @IsUUID()
  @IsNotEmpty()
  transactionId!: string;

  @IsOptional()
  @IsEnum(SettlementMode)
  settlementMode?: SettlementMode = SettlementMode.OFF_CHAIN;
}
