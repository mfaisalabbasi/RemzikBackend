import {
  IsEnum,
  IsUUID,
  IsOptional,
  IsString,
  IsNumber,
  IsPositive,
} from 'class-validator';
import { AdminAction } from 'src/audit/enums/audit-action.enum';

export class AdminActionDto {
  @IsEnum(AdminAction)
  action: AdminAction;

  @IsUUID()
  targetId: string;

  @IsOptional()
  @IsString()
  reason?: string;
}

export class UpdateAssetPriceDto {
  @IsNumber()
  @IsPositive()
  newPrice: number;
}
