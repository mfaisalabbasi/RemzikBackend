import {
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import {
  OrganizationMemberStatus,
  OrganizationRole,
} from '../enums/organization.enums';

export class CreateOrganizationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  legalName: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  tradingName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  jurisdiction?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  defaultCurrency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  registrationNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  taxIdentifier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  registeredAddress?: string;
}

export class UpdateOrganizationDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  legalName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  tradingName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  jurisdiction?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  defaultCurrency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  registrationNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  taxIdentifier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  registeredAddress?: string;
}

export class InviteMemberDto {
  @IsEmail()
  @MaxLength(255)
  email: string;

  @IsEnum(OrganizationRole)
  role: OrganizationRole;
}

export class UpdateMemberRoleDto {
  @IsEnum(OrganizationRole)
  role: OrganizationRole;
}

export class UpdateMemberStatusDto {
  @IsEnum(OrganizationMemberStatus)
  status: OrganizationMemberStatus;
}

export class InvitationTokenDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  token: string;
}

export class SelectOrganizationContextDto {
  @IsUUID()
  organizationId: string;
}
