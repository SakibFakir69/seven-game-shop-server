import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateOrderDto {
  /** Price, game and availability always come from this package record. */
  @IsUUID()
  packageId!: string;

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

  /** Accepted for older clients but ignored; the server looks the name up. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  verifiedUsername?: string;

  /**
   * Units of the selected package the customer is buying (1-50).
   * `amount` and `cost_price` are stored as totals (unit × quantity) so every
   * downstream profit/revenue report stays correct without changes.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  quantity?: number;
}
