/**
 * The shop runs on Bangladesh time (UTC+6, no daylight saving). Days and
 * months in reports must follow it: an order at 2 AM in Dhaka on 1 March is
 * a March sale, even though it is still 28 February in UTC.
 */
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function isDateOnly(value: string | null | undefined): value is string {
  return typeof value === 'string' && DATE_ONLY.test(value.trim());
}

/** Bangladesh calendar date, `YYYY-MM-DD`. */
export function dhakaDate(value: string | Date): string {
  return new Date(new Date(value).getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

/** Bangladesh calendar month, `YYYY-MM`. */
export function dhakaMonth(value: string | Date): string {
  return dhakaDate(value).slice(0, 7);
}

/** The instant a Bangladesh calendar day starts. */
export function dhakaDayStart(date: string): Date {
  return new Date(new Date(`${date}T00:00:00.000Z`).getTime() - DHAKA_OFFSET_MS);
}

/** The last millisecond of a Bangladesh calendar day. */
export function dhakaDayEnd(date: string): Date {
  return new Date(dhakaDayStart(date).getTime() + 24 * 60 * 60 * 1000 - 1);
}

/** The instant the current Bangladesh month started. */
export function dhakaMonthStart(now: Date = new Date()): Date {
  return dhakaDayStart(`${dhakaMonth(now)}-01`);
}

/**
 * Parses a report range. Date-only values are whole Bangladesh days; full
 * timestamps are used as given.
 */
export function parseDhakaRange(
  from: string | undefined,
  to: string | undefined,
  fallbackDays = 30,
): { start: Date; end: Date } {
  const now = new Date();
  const start = from
    ? isDateOnly(from)
      ? dhakaDayStart(from.trim())
      : new Date(from)
    : new Date(now.getTime() - fallbackDays * 24 * 60 * 60 * 1000);
  const end = to ? (isDateOnly(to) ? dhakaDayEnd(to.trim()) : new Date(to)) : now;
  return { start, end };
}
