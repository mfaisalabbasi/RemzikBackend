import {
  IsString,
  IsEnum,
  IsOptional,
  IsBoolean,
  MaxLength,
} from 'class-validator';
import { IntelligenceType } from '../enums/intelligence-type.enum';
import { IntelligencePillar } from '../enums/intelligence-pillar.enum';
import { IntelligenceStatus } from '../enums/intelligence-status.enum';

export class UpdateIntelligenceDto {
  @IsString()
  @IsOptional()
  @MaxLength(255)
  title?: string;

  @IsString()
  @IsOptional()
  @MaxLength(220)
  slug?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  subtitle?: string;

  @IsEnum(IntelligenceType)
  @IsOptional()
  type?: IntelligenceType;

  @IsEnum(IntelligencePillar)
  @IsOptional()
  pillar?: IntelligencePillar;

  @IsEnum(IntelligenceStatus)
  @IsOptional()
  status?: IntelligenceStatus;

  @IsString()
  @IsOptional()
  summary?: string;

  @IsString()
  @IsOptional()
  content?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  coverImageUrl?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  mediaUrl?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  guestName?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  guestRole?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  readingTimeOrDuration?: string;

  @IsBoolean()
  @IsOptional()
  isFeatured?: boolean;
}
