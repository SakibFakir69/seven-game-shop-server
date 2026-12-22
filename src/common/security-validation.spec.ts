import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { CreateOrderDto } from '../orders/dto/create-order.dto.js';
import { PlayersService } from '../players/players.service.js';

async function errorsFor(dto: object) {
  const errors = await validate(plainToInstance(CreateOrderDto, dto));
  return errors.map((e) => e.property);
}

describe('input hardening', () => {
  const base = { packageId: '11111111-1111-4111-8111-111111111111' };

  it('accepts normal server IDs and rejects anything else', async () => {
    expect(await errorsFor({ ...base, serverId: '2001' })).toEqual([]);
    expect(await errorsFor({ ...base, serverId: 'Asia (S1)' })).toEqual([]);
    expect(await errorsFor({ ...base, serverId: '1&admin=true' })).toEqual(['serverId']);
    expect(await errorsFor({ ...base, region: 'bd<script>' })).toEqual(['region']);
  });

  it('limits player lookups per customer', async () => {
    const service = new PlayersService({ client: {} } as any);
    for (let i = 0; i < 20; i += 1) {
      // No game given: each call fails validation after passing the limit.
      await expect(service.verify({}, 'user-1')).rejects.toMatchObject({ status: 400 });
    }
    await expect(service.verify({}, 'user-1')).rejects.toMatchObject({ status: 429 });
    await expect(service.verify({}, 'user-2')).rejects.toMatchObject({ status: 400 });
  });
});
