import { localMinuteOfDay, parseHhMm, startOfLocalDay, zonedParts, zonedToUtc } from '@yuki/kernel';

/** Quiet hours as minutes of the local day; `start > end` wraps past midnight. */
export type QuietHours = { startMin: number; endMin: number };

/** Parse `{ start: 'HH:MM', end: 'HH:MM' }`. */
export function parseQuietHours(q: { start: string; end: string }): QuietHours {
  const startMin = parseHhMm(q.start);
  const endMin = parseHhMm(q.end);
  if (startMin === undefined || endMin === undefined)
    throw new Error(`invalid quiet hours ${q.start}-${q.end}`);
  return { startMin, endMin };
}

/** Whether `date` falls in quiet hours (start inclusive, end exclusive). */
export function inQuietHours(q: QuietHours, date: Date, tz: string): boolean {
  if (q.startMin === q.endMin) return false;
  const m = localMinuteOfDay(date, tz);
  return q.startMin < q.endMin ? m >= q.startMin && m < q.endMin : m >= q.startMin || m < q.endMin;
}

/** The next local `end` time strictly after `date`. */
export function nextQuietEnd(q: QuietHours, date: Date, tz: string): Date {
  const day = startOfLocalDay(date, tz);
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(day.getTime() + i * 86_400_000 + 12 * 3_600_000), tz);
    const end = zonedToUtc(
      {
        year: p.year,
        month: p.month,
        day: p.day,
        hour: Math.floor(q.endMin / 60),
        minute: q.endMin % 60,
      },
      tz,
    );
    if (end.getTime() > date.getTime()) return end;
  }
  throw new Error('unreachable: no quiet end within 3 days');
}
