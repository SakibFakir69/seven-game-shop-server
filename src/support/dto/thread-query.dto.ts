import { IsISO8601, IsOptional } from 'class-validator';

export class ThreadQueryDto {
  /** Return only messages newer than this `created_at` (for polling). */
  @IsOptional()
  @IsISO8601()
  after?: string;
}
