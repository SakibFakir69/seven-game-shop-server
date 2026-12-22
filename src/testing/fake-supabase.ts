import type { SupabaseService } from '../supabase/supabase.service.js';

export type Row = Record<string, any>;
type Mode = 'select' | 'insert' | 'update' | 'upsert';
type Test = (row: Row) => boolean;

/** Splits on commas outside parentheses. */
function splitTop(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of expression) {
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    current += char;
  }
  return [...parts, current];
}

/** The subset of PostgREST `or()` syntax the services use. */
function parseCondition(condition: string): Test {
  if (condition.startsWith('and(')) {
    const tests = splitTop(condition.slice(4, -1)).map(parseCondition);
    return (row) => tests.every((test) => test(row));
  }
  const [, column, operator, value] = /^(\w+)\.(\w+)\.(.*)$/s.exec(condition) ?? [];
  if (operator === 'eq') return (row) => String(row[column]) === value;
  if (operator === 'in') return (row) => value.slice(1, -1).split(',').includes(row[column]);
  if (operator === 'ilike') {
    const needle = value.replaceAll('%', '').toLowerCase();
    return (row) => String(row[column] ?? '').toLowerCase().includes(needle);
  }
  throw new Error(`Unsupported or() condition: ${condition}`);
}

/** In-memory stand-in for the Supabase query builder used by the services. */
export function createFakeSupabase(
  db: Record<string, Row[]>,
  options: { failOn?: (table: string, mode: Mode, payload: any) => boolean } = {},
): SupabaseService & { files: Map<string, any> } {
  // Postgres keeps microseconds, so two inserts never share a time there.
  let lastCreatedAt = 0;
  const nextCreatedAt = () => {
    lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1);
    return new Date(lastCreatedAt).toISOString();
  };

  function from(table: string) {
    let mode: Mode = 'select';
    let payload: Row | Row[] | null = null;
    const filters: Array<{ column: string; value: any; op: 'eq' | 'is' | 'in' | 'contains' }> = [];
    let limitCount: number | null = null;
    const tests: Test[] = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let range: [number, number] | null = null;
    let head = false;
    let ignoreDuplicates = false;
    let conflictKeys: string[] = [];
    const compare = (column: string, test: (value: any) => boolean) => {
      tests.push((row) => row[column] !== null && row[column] !== undefined && test(row[column]));
      return chain;
    };

    const tableRows = (): Row[] => db[table];

    const matches = (row: Row) =>
      tests.every((test) => test(row)) &&
      filters.every((filter) => {
        const value = row[filter.column];
        if (filter.op === 'eq') return value === filter.value;
        if (filter.op === 'is') return (value ?? null) === filter.value;
        if (filter.op === 'in') return Array.isArray(filter.value) && filter.value.includes(value);
        if (filter.op === 'contains') {
          if (!Array.isArray(value)) return false;
          return (filter.value as unknown[]).every((item) => value.includes(item));
        }
        return false;
      });

    const execute = (): { data: any; error: any; count?: number } => {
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
        const inserted = items.map((item) => ({
          // Columns the real tables fill in by default.
          id: `fake-${tableRows().length + 1}`,
          created_at: nextCreatedAt(),
          ...item,
        }));
        tableRows().push(...inserted);
        return { data: inserted, error: null };
      }
      if (mode === 'upsert') {
        for (const item of payload as Row[]) {
          const existing = tableRows().find((row) => conflictKeys.every((key) => row[key] === item[key]));
          if (!existing) tableRows().push({ ...item });
          // Like Supabase: a conflict updates the row unless duplicates are ignored.
          else if (!ignoreDuplicates) Object.assign(existing, item);
        }
        return { data: null, error: null };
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
      const count = result.length;
      for (const { column, ascending } of [...orders].reverse()) {
        result = result.toSorted((a, b) => {
          const [x, y] = [a[column] ?? '', b[column] ?? ''];
          return (x < y ? -1 : x > y ? 1 : 0) * (ascending ? 1 : -1);
        });
      }
      if (range) result = result.slice(range[0], range[1] + 1);
      if (limitCount !== null) result = result.slice(0, limitCount);
      return { data: head ? null : result, error: null, count };
    };

    const chain: any = {
      select: (_columns?: string, selectOptions?: { head?: boolean }) => {
        head = selectOptions?.head === true;
        return chain;
      },
      upsert: (rows: Row | Row[], upsertOptions: { onConflict: string; ignoreDuplicates?: boolean }) => {
        mode = 'upsert';
        ignoreDuplicates = upsertOptions.ignoreDuplicates === true;
        payload = Array.isArray(rows) ? rows : [rows];
        conflictKeys = upsertOptions.onConflict.split(',');
        return chain;
      },
      or: (expression: string) => {
        const any = splitTop(expression).map(parseCondition);
        tests.push((row) => any.some((test) => test(row)));
        return chain;
      },
      neq: (column: string, value: any) => compare(column, (v) => v !== value),
      gt: (column: string, value: any) => compare(column, (v) => v > value),
      gte: (column: string, value: any) => compare(column, (v) => v >= value),
      lt: (column: string, value: any) => compare(column, (v) => v < value),
      lte: (column: string, value: any) => compare(column, (v) => v <= value),
      order: (column: string, orderOptions?: { ascending?: boolean }) => {
        orders.push({ column, ascending: orderOptions?.ascending !== false });
        return chain;
      },
      range: (start: number, end: number) => {
        range = [start, end];
        return chain;
      },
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
      is: (column: string, value: null | boolean) => {
        filters.push({ column, value, op: 'is' });
        return chain;
      },
      not: (column: string, _operator: 'is', _value: null) => compare(column, () => true),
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

  const files = new Map<string, unknown>();
  const storage = {
    from: (bucket: string) => ({
      upload: async (path: string, body: unknown, uploadOptions: unknown) => {
        files.set(`${bucket}/${path}`, { body, options: uploadOptions });
        return { data: { path }, error: null };
      },
      remove: async (paths: string[]) => {
        for (const path of paths) files.delete(`${bucket}/${path}`);
        return { data: null, error: null };
      },
      createSignedUrls: async (paths: string[]) => ({
        data: paths.map((path) => ({ path, signedUrl: `https://signed.test/${path}`, error: null })),
        error: null,
      }),
    }),
  };

  return { client: { from, storage }, files } as unknown as SupabaseService & {
    files: Map<string, any>;
  };
}
