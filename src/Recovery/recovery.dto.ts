import {
  IsString,
  IsNotEmpty,
  IsArray,
  IsOptional,
  Matches,
} from 'class-validator';

const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

export class CreateRecoveryRequestDto {
  @IsOptional()
  @IsString()
  @Matches(EVM_ADDRESS_REGEX, {
    message: 'oldWallet must be a valid 0x-prefixed EVM address when provided.',
  })
  oldWallet?: string;

  @IsOptional()
  @IsString()
  @Matches(EVM_ADDRESS_REGEX, {
    message: 'newWallet must be a valid 0x-prefixed EVM address when provided.',
  })
  newWallet?: string;

  @IsString()
  @IsNotEmpty()
  reason!: string;

  @IsArray()
  @IsOptional()
  documentUrls?: string[];
}
