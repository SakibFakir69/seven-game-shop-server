import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import * as controller from './banner.controller.js';

const dtoClasses = Object.values(controller).filter(
  (value): value is new () => object =>
    typeof value === 'function' && value.name.endsWith('Dto'),
);

describe('banner link validation', () => {
  it.each(dtoClasses.map((cls) => [cls.name, cls]))('%s only accepts safe links', async (_name, cls) => {
    const bad = async (linkUrl: string) =>
      (await validate(plainToInstance(cls as any, { linkUrl }))).some((e) => e.property === 'linkUrl');
    expect(await bad('/dashboard/games')).toBe(false);
    expect(await bad('https://example.com/offer')).toBe(false);
    expect(await bad('')).toBe(false);
    expect(await bad('javascript:alert(1)')).toBe(true);
    expect(await bad('//evil.com')).toBe(true);
    expect(await bad('/\\evil.com')).toBe(true);
  });
});
