import {
  IsString,
  IsNotEmpty,
  IsEnum,
  IsOptional,
  IsBoolean,
  MaxLength,
} from 'class-validator';
import { IntelligenceType } from '../enums/intelligence-type.enum';
import { IntelligencePillar } from '../enums/intelligence-pillar.enum';
import { IntelligenceStatus } from '../enums/intelligence-status.enum';

export class CreateIntelligenceDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  title: string;

  @IsString()
  @IsOptional()
  @MaxLength(220)
  slug?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  subtitle?: string;

  @IsEnum(IntelligenceType)
  type: IntelligenceType;

  @IsEnum(IntelligencePillar)
  pillar: IntelligencePillar;

  @IsEnum(IntelligenceStatus)
  @IsOptional()
  status?: IntelligenceStatus;

  @IsString()
  @IsNotEmpty()
  summary: string;

  @IsString()
  @IsNotEmpty()
  content: string;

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
