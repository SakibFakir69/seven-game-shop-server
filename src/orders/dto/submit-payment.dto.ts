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

  // bKash and Nagad transaction IDs are letters and digits only. Anything
  // else ("ABC123." or "-ABC123") would slip past the duplicate check and let
  // one payment be claimed for several orders, so it is refused, and the ID
  // is stored in capitals so case cannot do the same.
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @MinLength(6)
  @MaxLength(30)
  @Matches(/^[A-Z0-9]+$/, {
    message: 'Transaction ID can only contain letters and numbers.',
  })
  trxId!: string;
}
