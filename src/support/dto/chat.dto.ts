import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Text, a photo (multipart field `image`), or both. */
export class SendChatMessageDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(5000)
  @Matches(/^[^<>]*$/, { message: 'message contains invalid characters' })
  body?: string;

  /** The order this message is about. */
  @IsOptional()
  @IsUUID()
  orderId?: string;
}

export class ChatMessagesQueryDto {
  /** Older messages than this message ID (scrolling up). */
  @IsOptional()
  @IsUUID()
  before?: string;

  /** Newer messages than this message ID (polling). */
  @IsOptional()
  @IsUUID()
  after?: string;
}

export class ChatListQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  unread?: 'true' | 'false';

  @IsOptional()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}
