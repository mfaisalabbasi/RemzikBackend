import { IsEnum, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  OfferingStatus,
  ReviewGateStatus,
} from '../enums/investment-product.enum';

export class UpdateProductReviewDto {
  @IsOptional()
  @IsEnum(ReviewGateStatus)
  legalReviewStatus?: ReviewGateStatus;

  @IsOptional()
  @IsEnum(ReviewGateStatus)
  shariahReviewStatus?: ReviewGateStatus;

  @IsOptional()
  @IsEnum(OfferingStatus)
  offeringStatus?: OfferingStatus;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  rejectionReason?: string;
}
