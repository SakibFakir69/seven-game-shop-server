import { Transform } from 'class-transformer';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** One chat message a customer sends on their own support ticket. */
export class SendMessageDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  @Matches(/^[^<>]*$/, { message: 'message contains invalid characters' })
  body!: string;
}
