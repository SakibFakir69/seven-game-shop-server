import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Upper-case currency codes, so "bdt" is accepted as BDT. */
const upper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

/**
 * Money: numbers or numeric strings, rounded to paisa. "86.999" becomes
 * 87, instead of failing with an unreadable decimal-places error.
 */
const money = ({ value }: { value: unknown }) => {
  if (value === '' || value === null || value === undefined) return undefined;
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isFinite(n)
    ? Math.round((n + Number.EPSILON) * 100) / 100
    : value;
};

const integer = ({ value }: { value: unknown }) => {
  if (value === '' || value === null || value === undefined) return undefined;
  const n = typeof value === 'string' ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isFinite(n) ? Math.trunc(n) : value;
};

/**
 * Plain text: no HTML tags and no control characters. A lone "<" or ">"
 * is fine, so supplier text such as "Delivery: < 5 minutes" is accepted.
 */
const PLAIN_TEXT = /^(?![\s\S]*<\s*[a-z!/?])[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/i;

/**
 * Supplier keys look like "legends/global/86 diamonds", so slashes and
 * spaces are allowed besides letters, digits and . _ : - ( ) + &.
 */
const IDENTIFIER = /^[A-Za-z0-9 ._:/()+&-]*$/;

export const MAX_PACKAGE_PRICE = 10_000_000;

export class CreatePackageDto {
  @IsUUID('all', { message: 'Choose a game.' })
  gameId!: string;

  @Transform(trim)
  @IsString({ message: 'Package name is required.' })
  @MinLength(1, { message: 'Package name is required.' })
  @MaxLength(120, { message: 'Package name can be at most 120 characters.' })
  @Matches(PLAIN_TEXT, { message: 'Package name cannot contain HTML or control characters.' })
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000, { message: 'Description can be at most 1000 characters.' })
  @Matches(PLAIN_TEXT, { message: 'Description cannot contain HTML or control characters.' })
  description?: string;

  @IsOptional()
  @Transform(money)
  @IsNumber({ allowNaN: false, allowInfinity: false }, { message: 'Cost price must be a number.' })
  @Min(0, { message: 'Cost price cannot be negative.' })
  @Max(MAX_PACKAGE_PRICE, { message: 'Cost price is too large.' })
  price?: number;

  @Transform(money)
  @IsNumber({ allowNaN: false, allowInfinity: false }, { message: 'Selling price must be a number.' })
  @Min(0, { message: 'Selling price cannot be negative.' })
  @Max(MAX_PACKAGE_PRICE, { message: 'Selling price is too large.' })
  sellingPrice!: number;

  @IsOptional()
  @Transform(upper)
  @IsString()
  @Matches(/^[A-Z]{3}$/, { message: 'Currency must be a 3-letter code such as BDT.' })
  currency?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100, { message: 'Region can be at most 100 characters.' })
  @Matches(PLAIN_TEXT, { message: 'Region cannot contain HTML or control characters.' })
  region?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200, { message: 'Package identifier can be at most 200 characters.' })
  @Matches(IDENTIFIER, {
    message: 'Package identifier may contain letters, numbers, spaces and . _ : / ( ) + & -',
  })
  packageIdentifier?: string;

  @IsOptional()
  @IsBoolean({ message: 'isActive must be true or false.' })
  isActive?: boolean;

  @IsOptional()
  @Transform(integer)
  @IsInt({ message: 'Display order must be a whole number.' })
  @Min(0, { message: 'Display order cannot be negative.' })
  @Max(100000, { message: 'Display order is too large.' })
  displayOrder?: number;
}
