import { Transform } from 'class-transformer';
import {
  IsIn,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class SubmitPaymentDto {
  @IsIn(['bkash', 'nagad', 'bank'])
  paymentMethod!: 'bkash' | 'nagad' | 'bank';

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(5)
  @MaxLength(30)
  @Matches(/^[0-9+\-\s]+$/, {
    message: 'senderNumber must contain only digits, spaces, + or -',
  })
  senderNumber!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(4)
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9._-]+$/, {
    message: 'trxId contains invalid characters',
  })
  trxId!: string;
}
