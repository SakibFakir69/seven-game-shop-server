import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { CreatePackageDto } from './create-package.dto.js';
import { UpdatePackageDto } from './update-package.dto.js';

const GAME = '11111111-1111-4111-8111-111111111111';

async function check(cls: any, body: object) {
  const dto = plainToInstance(cls, body);
  const errors = await validate(dto as object, { whitelist: true, forbidUnknownValues: true });
  return { dto: dto as any, errors: errors.flatMap((e) => Object.values(e.constraints ?? {})) };
}

describe('package validation', () => {
  it('accepts a synced supplier package as it is stored', async () => {
    const { errors } = await check(UpdatePackageDto, {
      name: '86 Diamonds (Bonus +8)',
      description: 'Delivery: < 5 minutes',
      packageIdentifier: 'legends/global/86 diamonds',
      region: 'Global',
      currency: 'bdt',
      price: '120.4500',
      sellingPrice: 139.999,
      displayOrder: '3',
    });
    expect(errors).toEqual([]);
  });

  it('cleans up numbers and currency', async () => {
    const { dto, errors } = await check(CreatePackageDto, {
      gameId: GAME,
      name: '86 Diamonds',
      sellingPrice: '139.999',
      price: '',
      currency: 'bdt',
      displayOrder: '2',
    });
    expect(errors).toEqual([]);
    expect(dto.sellingPrice).toBe(140);
    expect(dto.price).toBeUndefined();
    expect(dto.currency).toBe('BDT');
    expect(dto.displayOrder).toBe(2);
  });

  it('gives readable messages for real mistakes', async () => {
    const { errors } = await check(CreatePackageDto, {
      gameId: 'nope',
      name: '<script>alert(1)</script>',
      sellingPrice: -1,
      currency: 'TAKA',
      packageIdentifier: 'bad"id',
    });
    expect(errors).toEqual(
      expect.arrayContaining([
        'Choose a game.',
        'Package name cannot contain HTML or control characters.',
        'Selling price cannot be negative.',
        'Currency must be a 3-letter code such as BDT.',
        'Package identifier may contain letters, numbers, spaces and . _ : / ( ) + & -',
      ]),
    );
  });

  it('allows a partial update with only the selling price', async () => {
    const { errors } = await check(UpdatePackageDto, { sellingPrice: 99 });
    expect(errors).toEqual([]);
  });
});

describe('pricing input validation', () => {
  it('rounds margins, rates and prices instead of rejecting extra decimals', async () => {
    const { UpdatePackagePricingDto, UpdatePricingSettingsDto, UpdateUsdtRateDto } = await import(
      '../../pricing/dto/pricing.dto.js'
    );
    const price = await check(UpdatePackagePricingDto, { sellingPrice: '139.999' });
    expect(price.errors).toEqual([]);
    expect(price.dto.sellingPrice).toBe(140);

    const margin = await check(UpdatePricingSettingsDto, { profitMargin: 12.345 });
    expect(margin.errors).toEqual([]);
    expect(margin.dto.profitMargin).toBe(12.35);

    const rate = await check(UpdateUsdtRateDto, { usdtRate: '122.123456' });
    expect(rate.errors).toEqual([]);
    expect(rate.dto.usdtRate).toBe(122.1235);

    const bad = await check(UpdateUsdtRateDto, { usdtRate: 0 });
    expect(bad.errors).toContain('USDT rate must be greater than 0.');
  });
});
