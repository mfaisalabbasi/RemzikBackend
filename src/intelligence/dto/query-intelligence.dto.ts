import { IsOptional, IsEnum, IsBooleanString, IsString } from 'class-validator';
import { IntelligenceType } from '../enums/intelligence-type.enum';
import { IntelligencePillar } from '../enums/intelligence-pillar.enum';
import { IntelligenceStatus } from '../enums/intelligence-status.enum';

export class QueryIntelligenceDto {
  @IsEnum(IntelligenceType)
  @IsOptional()
  type?: IntelligenceType;

  @IsEnum(IntelligencePillar)
  @IsOptional()
  pillar?: IntelligencePillar;

  @IsEnum(IntelligenceStatus)
  @IsOptional()
  status?: IntelligenceStatus;

  @IsBooleanString()
  @IsOptional()
  featured?: string;

  @IsString()
  @IsOptional()
  search?: string;
}
