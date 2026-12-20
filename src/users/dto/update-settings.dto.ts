import { Type } from 'class-transformer';
import { IsBoolean, IsOptional, ValidateNested } from 'class-validator';

/**
 * Which notification categories the customer wants in their bell.
 * Omitted keys keep their current value, so partial saves are safe.
 */
export class NotificationPreferencesDto {
  @IsOptional()
  @IsBoolean()
  orderUpdates?: boolean;

  @IsOptional()
  @IsBoolean()
  promotions?: boolean;

  @IsOptional()
  @IsBoolean()
  announcements?: boolean;
}

/** Body for `POST /users/me/settings`. */
export class UpdateSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => NotificationPreferencesDto)
  notify?: NotificationPreferencesDto;
}
