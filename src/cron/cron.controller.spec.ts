import { bearerMatches, CronController } from './cron.controller.js';

describe('CronController', () => {
  afterEach(() => {
    delete process.env.CRON_SECRET;
  });

  it('matches only the exact bearer secret', () => {
    expect(bearerMatches('Bearer s3cret', 's3cret')).toBe(true);
    expect(bearerMatches('Bearer s3cre', 's3cret')).toBe(false);
    expect(bearerMatches(undefined, 's3cret')).toBe(false);
    expect(bearerMatches('Bearer ', '')).toBe(false);
  });

  it('refuses calls without the secret and runs the jobs with it', async () => {
    const pricing = { syncSupplier: vi.fn().mockResolvedValue({ errors: [] }) };
    const activity = { purgeOldLogs: vi.fn().mockResolvedValue({ purged: true }) };
    const orders = { expireUnpaid: vi.fn().mockResolvedValue({ expired: 2 }) };
    const controller = new CronController(pricing as any, activity as any, orders as any);

    await expect(controller.daily('Bearer x')).rejects.toMatchObject({ status: 503 });
    process.env.CRON_SECRET = 'top-secret';
    await expect(controller.daily('Bearer wrong')).rejects.toMatchObject({ status: 401 });

    const result = await controller.daily('Bearer top-secret');
    expect(result).toMatchObject({ purge: { purged: true }, syncError: null, unpaid: { expired: 2 } });
    expect(pricing.syncSupplier).toHaveBeenCalledWith({}, null);
  });
});
