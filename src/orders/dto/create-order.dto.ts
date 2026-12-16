import {
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateOrderDto {
  /** Preferred flow: authoritative package selected by ID. */
  @IsOptional()
  @IsUUID()
  packageId?: string;

  /** Legacy/catalog flow (required when packageId is omitted). */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  gameId?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  gameName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  region?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  playerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  serverId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  verifiedUsername?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  packageName?: string;

  /**
   * Kept optional for backwards compatibility with existing clients.
   * The value is never trusted — the authoritative price is resolved from
   * the package record or the server-side catalog.
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  price?: number;
}
