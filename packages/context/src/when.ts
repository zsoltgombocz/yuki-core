import { zonedParts } from '@yuki/kernel';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The local calendar date `YYYY-MM-DD` of an instant. */
export function localDate(iso: string, tz: string): string {
  const p = zonedParts(new Date(iso), tz);
  return `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * When something was, relative to now, in local days (live
 * day 3: a Sunday plan was asked about on Monday as "today"): `today`,
 * `yesterday (Sunday)`, `Saturday, 3 days ago`, or `12 days ago` further back.
 */
export function relativeDay(iso: string, now: Date, tz: string): string {
  return relativeLocalDay(localDate(iso, tz), now, tz);
}

/** {@link relativeDay} for a local calendar date `YYYY-MM-DD` (a session's day). */
export function relativeLocalDay(day: string, now: Date, tz: string): string {
  const [y = 0, m = 1, d = 1] = day.split('-').map(Number);
  const b = zonedParts(now, tz);
  const days = Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(y, m - 1, d)) / 86_400_000,
  );
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? '';
  if (days <= 0) return 'today';
  if (days === 1) return `yesterday (${weekday})`;
  if (days < 7) return `${weekday}, ${String(days)} days ago`;
  return `${String(days)} days ago`;
}
