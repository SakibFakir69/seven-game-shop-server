import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { SubmitPaymentDto } from './dto/submit-payment.dto.js';
import { normalizeTrxId } from './orders.service.js';

async function errorsFor(trxId: string) {
  const dto = plainToInstance(SubmitPaymentDto, {
    paymentMethod: 'bkash',
    senderNumber: '01700000000',
    trxId,
  });
  const errors = await validate(dto);
  return { dto, errors: errors.map((error) => error.property) };
}

describe('transaction IDs', () => {
  it('are stored in capitals', async () => {
    const { dto, errors } = await errorsFor(' 8n7a6b5c4d ');
    expect(errors).toEqual([]);
    expect(dto.trxId).toBe('8N7A6B5C4D');
  });

  it('refuse punctuation that would dodge the duplicate check', async () => {
    for (const trick of ['8N7A6B5C4D.', '-8N7A6B5C4D', '8N7A_6B5C4D', '8N7A 6B5C4D']) {
      expect((await errorsFor(trick)).errors).toContain('trxId');
    }
  });

  it('compare by letters and digits for older saved IDs', () => {
    expect(normalizeTrxId('8n7a6b5c4d.')).toBe(normalizeTrxId('8N7A6B5C4D'));
    expect(normalizeTrxId(null)).toBe('');
  });
});
