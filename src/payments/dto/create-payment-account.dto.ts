import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export const PAYMENT_METHODS = ['bkash', 'nagad', 'bank'] as const;
export const PAYMENT_ACCOUNT_TYPES = [
  'personal',
  'agent',
  'merchant',
  'business',
] as const;

export class CreatePaymentAccountDto {
  @IsIn(PAYMENT_METHODS)
  method!: (typeof PAYMENT_METHODS)[number];

  @Transform(trim)
  @IsString()
  @MinLength(4)
  @MaxLength(50)
  @Matches(/^[A-Za-z0-9+\-\s]+$/, {
    message: 'accountNumber contains invalid characters',
  })
  accountNumber!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  @Matches(/^[^<>]*$/, { message: 'accountName contains invalid characters' })
  accountName?: string;

  @IsOptional()
  @Transform(trim)
  @IsIn(PAYMENT_ACCOUNT_TYPES)
  accountType?: (typeof PAYMENT_ACCOUNT_TYPES)[number];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  @Matches(/^[^<>]*$/, { message: 'instructions contains invalid characters' })
  instructions?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  displayOrder?: number;
}
