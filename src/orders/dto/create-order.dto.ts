import {
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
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
  @MaxLength(40)
  @Matches(/^[A-Za-z0-9 _-]{0,40}$/, { message: 'region is not valid' })
  region?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  playerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(/^[A-Za-z0-9 ._()-]{0,60}$/, {
    message: 'serverId may only contain letters, numbers, spaces and . _ ( ) -',
  })
  serverId?: string;

  /** Subscription packs: the customer's account email for the service. */
  @IsOptional()
  @IsEmail({}, { message: 'accountEmail must be a valid email address' })
  @MaxLength(254)
  accountEmail?: string;

  /** Subscription packs: the account password. Stored encrypted, erased after the order. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  accountPassword?: string;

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
