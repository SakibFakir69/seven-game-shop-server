import { ActivityService, LOG_RETENTION_DAYS } from './activity.service.js';

function client(rpcError: unknown) {
  const deletes: Array<{ table: string; column: string; cutoff: string; onlyProcessed?: boolean }> = [];
  return {
    deletes,
    rpc: vi.fn().mockResolvedValue({ error: rpcError }),
    from: (table: string) => ({
      delete: () => ({
        lt: (column: string, cutoff: string) => {
          const entry: (typeof deletes)[number] = { table, column, cutoff };
          deletes.push(entry);
          const query: any = {
            not: (col: string, op: string, value: unknown) => {
              entry.onlyProcessed = col === 'processed_at' && op === 'is' && value === null;
              return query;
            },
            then: (resolve: any) => resolve({ error: null }),
          };
          return query;
        },
      }),
    }),
  };
}

describe('ActivityService log retention', () => {
  it('keeps 30 days of logs', () => {
    expect(LOG_RETENTION_DAYS).toBe(30);
  });

  it('uses the database function when it exists', async () => {
    const db = client(null);
    const service = new ActivityService({ client: db } as any);
    await expect(service.purgeOldLogs()).resolves.toEqual({ purged: true });
    expect(db.rpc).toHaveBeenCalledWith('purge_old_logs', { keep_days: 30 });
    expect(db.deletes).toHaveLength(0);
  });

  it('falls back to deleting old rows from each log table', async () => {
    const db = client({ message: 'function does not exist' });
    const service = new ActivityService({ client: db } as any);
    const before = Date.now() - 30 * 24 * 60 * 60 * 1000;

    await expect(service.purgeOldLogs()).resolves.toEqual({ purged: true });

    expect(db.deletes.map((d) => `${d.table}.${d.column}`)).toEqual([
      'activity_logs.created_at',
      'pricing_history.created_at',
      'supplier_webhook_events.received_at',
    ]);
    expect(db.deletes.map((d) => Boolean(d.onlyProcessed))).toEqual([false, false, true]);
    const cutoff = new Date(db.deletes[0].cutoff).getTime();
    expect(Math.abs(cutoff - before)).toBeLessThan(5000);
  });
});
