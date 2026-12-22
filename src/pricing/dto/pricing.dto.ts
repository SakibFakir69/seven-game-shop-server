import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Rounds numbers (or numeric strings) to `places`; null and blanks stay null. */
const rounded =
  (places: number) =>
  ({ value }: { value: unknown }) => {
    if (value === null || value === '') return null;
    if (value === undefined) return undefined;
    const n = typeof value === 'string' ? Number(value.trim()) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) return value;
    const factor = 10 ** places;
    return Math.round((n + Number.EPSILON) * factor) / factor;
  };

export class UpdatePricingSettingsDto {
  @IsOptional()
  @IsUUID()
  supplierId?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'supplierGameSlug must be lowercase letters, numbers and hyphens',
  })
  supplierGameSlug?: string | null;

  @IsOptional()
  @Transform(rounded(2))
  @IsNumber({}, { message: 'Profit margin must be a number.' })
  @Min(0, { message: 'Profit margin cannot be negative.' })
  @Max(1000, { message: 'Profit margin can be at most 1000%.' })
  profitMargin?: number | null;

  @IsOptional()
  @IsIn(['AUTO', 'MANUAL'])
  pricingMode?: 'AUTO' | 'MANUAL';

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/** The one USDT -> BDT rate used for every RechargeGames price. */
export class UpdateUsdtRateDto {
  @Transform(rounded(4))
  @IsNumber({}, { message: 'USDT rate must be a number.' })
  @Min(0.0001, { message: 'USDT rate must be greater than 0.' })
  @Max(1000, { message: 'USDT rate can be at most 1000.' })
  usdtRate!: number;
}

export class UpdatePackagePricingDto {
  @IsOptional()
  @Transform(rounded(2))
  @IsNumber({}, { message: 'Selling price must be a number.' })
  @Min(0, { message: 'Selling price cannot be negative.' })
  @Max(10_000_000, { message: 'Selling price is too large.' })
  sellingPrice?: number | null;

  @IsOptional()
  @IsIn(['AUTO', 'MANUAL'])
  pricingMode?: 'AUTO' | 'MANUAL';

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  isPublished?: boolean;
}

export class SyncSupplierDto {
  @IsOptional()
  @IsUUID()
  gameId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'slug must be lowercase letters, numbers and hyphens',
  })
  slug?: string;
}

export class PricingHistoryQueryDto {
  @IsOptional()
  @IsUUID()
  gameId?: string;

  @IsOptional()
  @IsUUID()
  packageId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(80)
  @Matches(/^[a-z0-9_:-]*$/i)
  action?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(30)
  @Matches(/^[a-z0-9_:-]*$/i)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  from?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

/** Switches one region of one game on or off. */
export class SetRegionDto {
  @IsString()
  @MaxLength(60)
  @Matches(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, {
    message: 'Region names may contain letters, numbers, spaces and . _ -',
  })
  region!: string;

  @IsBoolean()
  enabled!: boolean;
}

/** Links a shop game to a supplier game, or unlinks it with null. */
export class LinkSupplierGameDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Matches(/^[a-z0-9][a-z0-9-]*$/i, {
    message: 'Supplier game must be a slug like mobile-legends',
  })
  slug!: string | null;
}

/** A RechargeGames game to add to the shop as a new game. */
export class ImportSupplierGameDto {
  @IsString()
  @MaxLength(100)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'Supplier game must be a slug like mobile-legends',
  })
  slug!: string;
}
