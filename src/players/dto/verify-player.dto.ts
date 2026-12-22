import { IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';

export class VerifyPlayerDto {
  /** Game to verify against — send either the UUID or the slug. */
  @IsOptional()
  @IsUUID()
  gameId?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  slug?: string;

  /** Player UID / user ID typed by the customer. */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  playerId?: string;

  /** Only sent for games whose `requires_server_id` flag is on. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  @Matches(/^[A-Za-z0-9 ._()-]{0,60}$/, {
    message: 'serverId may only contain letters, numbers, spaces and . _ ( ) -',
  })
  serverId?: string;
}
