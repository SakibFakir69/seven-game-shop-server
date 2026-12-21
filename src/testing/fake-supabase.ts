import type { SupabaseService } from '../supabase/supabase.service.js';

export type Row = Record<string, any>;
type Mode = 'select' | 'insert' | 'update';

/** In-memory stand-in for the Supabase query builder used by the services. */
export function createFakeSupabase(
  db: Record<string, Row[]>,
  options: { failOn?: (table: string, mode: Mode, payload: any) => boolean } = {},
): SupabaseService {
  function from(table: string) {
    let mode: Mode = 'select';
    let payload: Row | Row[] | null = null;
    const filters: Array<{ column: string; value: any; op: 'eq' | 'in' | 'contains' }> = [];
    let limitCount: number | null = null;

    const tableRows = (): Row[] => db[table];

    const matches = (row: Row) =>
      filters.every((filter) => {
        const value = row[filter.column];
        if (filter.op === 'eq') return value === filter.value;
        if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(value);
        if (filter.op === 'contains') {
          if (!Array.isArray(value)) return false;
          return (filter.value as unknown[]).every((item) => value.includes(item));
        }
        return false;
      });

    const execute = (): { data: any; error: any } => {
      if (options.failOn?.(table, mode, payload)) {
        return { data: null, error: { code: 'XX000', message: 'database unavailable' } };
      }
      if (mode === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload ?? {}];
        if (table === 'supplier_webhook_events') {
          for (const item of items) {
            if (db.supplier_webhook_events.some((row) => row.id === item.id)) {
              return {
                data: null,
                error: { code: '23505', message: 'duplicate key value violates unique constraint' },
              };
            }
          }
        }
        const inserted = items.map((item) => ({ ...item }));
        tableRows().push(...inserted);
        return { data: inserted, error: null };
      }
      if (mode === 'update') {
        const updated: Row[] = [];
        for (const row of tableRows()) {
          if (!matches(row)) continue;
          Object.assign(row, payload as Row);
          updated.push(row);
        }
        return { data: updated, error: null };
      }
      let result = tableRows().filter(matches).map((row) => ({ ...row }));
      if (limitCount !== null) result = result.slice(0, limitCount);
      return { data: result, error: null };
    };

    const chain: any = {
      select: () => chain,
      insert: (rows: Row | Row[]) => {
        mode = 'insert';
        payload = rows;
        return chain;
      },
      update: (patch: Row) => {
        mode = 'update';
        payload = patch;
        return chain;
      },
      eq: (column: string, value: any) => {
        filters.push({ column, value, op: 'eq' });
        return chain;
      },
      in: (column: string, value: any[]) => {
        filters.push({ column, value, op: 'in' });
        return chain;
      },
      contains: (column: string, value: any[]) => {
        filters.push({ column, value, op: 'contains' });
        return chain;
      },
      filter: (column: string, operator: string, value: any) => {
        if (operator === 'cs') {
          const parsed = typeof value === 'string' ? JSON.parse(value) : value;
          filters.push({
            column,
            value: Array.isArray(parsed) ? parsed : [parsed],
            op: 'contains',
          });
        }
        return chain;
      },
      limit: (count: number) => {
        limitCount = count;
        return chain;
      },
      maybeSingle: async () => {
        const result = execute();
        if (result.error) return result;
        return { data: Array.isArray(result.data) ? result.data[0] ?? null : result.data, error: null };
      },
      single: async () => {
        const result = execute();
        if (result.error) return result;
        const row = Array.isArray(result.data) ? result.data[0] ?? null : result.data;
        return row ? { data: row, error: null } : { data: null, error: { message: 'No rows found' } };
      },
      // oxlint-disable-next-line unicorn/no-thenable -- emulate Supabase's thenable query builder
      then: (onFulfilled: any, onRejected: any) => Promise.resolve(execute()).then(onFulfilled, onRejected),
    };
    return chain;
  }

  return { client: { from } } as unknown as SupabaseService;
}
