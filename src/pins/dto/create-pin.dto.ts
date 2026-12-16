import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
} from 'class-validator';

const toNumber = ({ value }: { value: unknown }) => {
  if (value === null || value === undefined || value === '') return value;
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : value;
};

/**
 * Adds PIN stock.
 *
 * The admin only has to enter the PIN face value and what it cost:
 *   { "amount": 400, "buyPrice": 780 }
 *
 * `quantity` is optional (default 1) for buying several identical PINs at
 * once. Codes are generated internally; the admin never types them.
 */
export class CreatePinDto {
  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  buyPrice!: number;

  @IsOptional()
  @Transform(toNumber)
  @IsInt()
  @Min(1)
  @Max(500)
  quantity?: number;
}
