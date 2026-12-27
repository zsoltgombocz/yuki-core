import { formatHhMm, zonedParts } from '@yuki/kernel';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY_MS = 86_400_000;

/** Days between two local calendar dates (b − a). */
function localDayDiff(aMs: number, bMs: number, tz: string): number {
  const a = zonedParts(new Date(aMs), tz);
  const b = zonedParts(new Date(bMs), tz);
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY_MS,
  );
}

/**
 * The local clock of an instant, named against today:
 * `06:00 today`, `21:49 tomorrow`, `23:10 yesterday`, `Monday 18:00`,
 * `Thu 24 Dec 18:00` further away.
 */
export function localClock(atMs: number, nowMs: number, tz: string): string {
  const at = new Date(atMs);
  const hhmm = formatHhMm(at, tz);
  const days = localDayDiff(nowMs, atMs, tz);
  if (days === 0) return `${hhmm} today`;
  if (days === 1) return `${hhmm} tomorrow`;
  if (days === -1) return `${hhmm} yesterday`;
  const p = zonedParts(at, tz);
  if (Math.abs(days) < 7) return `${WEEKDAYS[p.weekday] ?? ''} ${hhmm}`;
  return `${(WEEKDAYS[p.weekday] ?? '').slice(0, 3)} ${String(p.day)} ${MONTHS[p.month - 1] ?? ''} ${hhmm}`;
}

/** A span in words: `just now`, `17 min`, `2 h 53 min`, `3 days`. */
export function spanText(ms: number): string {
  const min = Math.round(Math.abs(ms) / 60_000);
  if (min < 1) return 'less than a minute';
  if (min < 60) return `${String(min)} min`;
  const h = Math.floor(min / 60);
  if (h < 48) {
    const rest = min % 60;
    return `${String(h)} h${rest > 0 ? ` ${String(rest)} min` : ''}`;
  }
  return `${String(Math.round(min / 1440))} days`;
}

/**
 * Time digested in code for the model: a relative span plus the local clock,
 * never a bare ISO string. Past: `12 h ago (06:00 today)`; future:
 * `in 2 h 53 min (21:49 today)`.
 */
export function digestTime(atIso: string, nowMs: number, tz: string): string {
  const atMs = Date.parse(atIso);
  if (!Number.isFinite(atMs)) return 'at an unknown time';
  const d = atMs - nowMs;
  const clock = localClock(atMs, nowMs, tz);
  if (Math.abs(d) < 60_000) return `just now (${clock})`;
  return d < 0 ? `${spanText(d)} ago (${clock})` : `in ${spanText(d)} (${clock})`;
}

/** True when the instant is in the past. */
export function isPast(atIso: string, nowMs: number): boolean {
  const t = Date.parse(atIso);
  return Number.isFinite(t) && t <= nowMs;
}
