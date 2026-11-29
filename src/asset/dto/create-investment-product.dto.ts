import {
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  EligibilityTier,
  OfferingStructure,
  ReviewGateStatus,
} from '../enums/investment-product.enum';

export class CreateInvestmentProductDto {
  @IsString()
  @IsNotEmpty()
  productName!: string;

  @IsEnum(OfferingStructure)
  offeringStructure!: OfferingStructure;

  @Type(() => Number)
  @IsNumber()
  @Min(1)
  minimumInvestment!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(1)
  targetRaise!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  durationMonths!: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  expectedYield!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  managementFeePercent?: number;

  @IsOptional()
  @IsEnum(EligibilityTier)
  eligibilityTier?: EligibilityTier;

  @IsString()
  @IsNotEmpty()
  riskDisclosureSummary!: string;

  @IsOptional()
  @IsEnum(ReviewGateStatus)
  legalReviewStatus?: ReviewGateStatus;

  @IsOptional()
  @IsEnum(ReviewGateStatus)
  shariahReviewStatus?: ReviewGateStatus;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  tokenSupply?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  unitPrice?: number;

  @IsOptional()
  @IsString()
  symbol?: string;

  @IsOptional()
  @IsString()
  metadataHash?: string;
}
