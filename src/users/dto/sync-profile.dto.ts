
import { IsBoolean, IsOptional, IsISO8601 } from 'class-validator';

export class SyncProfileDto {
  @IsOptional() @IsBoolean() terms_accepted?: boolean;
  @IsOptional() @IsISO8601() terms_accepted_at?: string;
}