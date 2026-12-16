import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateTicketDto {
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  @Matches(/^[^<>]*$/, { message: 'subject contains invalid characters' })
  subject!: string;

  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  @Matches(/^[^<>]*$/, { message: 'message contains invalid characters' })
  message!: string;

  @IsOptional()
  @IsUUID()
  orderId?: string;
}
