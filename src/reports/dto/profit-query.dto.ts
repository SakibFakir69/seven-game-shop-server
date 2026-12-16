import { IsISO8601, IsOptional, IsUUID } from 'class-validator';

export class ProfitQueryDto {
  /** Inclusive start date (ISO 8601). Defaults to 30 days ago. */
  @IsOptional()
  @IsISO8601()
  from?: string;

  /** Inclusive end date (ISO 8601). Defaults to now. */
  @IsOptional()
  @IsISO8601()
  to?: string;

  @IsOptional()
  @IsUUID()
  gameId?: string;

  @IsOptional()
  @IsUUID()
  packageId?: string;
}
