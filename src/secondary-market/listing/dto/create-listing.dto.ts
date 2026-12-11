import {
  IsNumber,
  IsPositive,
  IsUUID,
  IsOptional,
  IsDateString,
  IsString,
} from 'class-validator';

export class CreateListingDto {
  @IsUUID()
  assetId: string;

  @IsOptional()
  @IsUUID()
  productId?: string;

  @IsNumber()
  @IsPositive()
  unitsForSale: number;

  @IsNumber()
  @IsPositive()
  pricePerUnit: number;

  @IsOptional()
  @IsString()
  approvalTxHash?: string;

  @IsOptional()
  @IsDateString()
  expiresAt?: string;
}
