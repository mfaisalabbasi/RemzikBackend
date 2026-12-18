import { IsString, IsNumber, IsPositive, IsOptional } from 'class-validator';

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
