/** Calendar fields of an instant in a time zone. */
export type ZonedParts = {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday … 6 = Saturday */
  weekday: number;
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatterCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(tz, f);
  }
  return f;
}

/** True when `tz` is an IANA time zone known to the runtime. */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz.length > 0;
  } catch {
    return false;
  }
}

/** Local calendar fields of `date` in `tz`. */
export function zonedParts(date: Date, tz: string): ZonedParts {
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const p of formatter(tz).formatToParts(date)) parts[p.type] = p.value;
  const weekday = WEEKDAYS.indexOf((parts.weekday ?? 'Sun') as (typeof WEEKDAYS)[number]);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday,
  };
}

/** Offset of `tz` from UTC at `date`, in milliseconds (positive east of UTC). */
export function tzOffsetMs(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Local date-time fields used to build an instant. */
export type LocalDateTime = {
  year: number;
  month: number;
  day: number;
  hour?: number;
  minute?: number;
  second?: number;
};

/**
 * The instant at which the wall clock in `tz` shows `local`. Fields may
 * overflow (e.g. `day: 32`) and are normalized like `Date.UTC`. In a DST gap
 * the result is shifted forward by the gap.
 */
export function zonedToUtc(local: LocalDateTime, tz: string): Date {
  const wall = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour ?? 0,
    local.minute ?? 0,
    local.second ?? 0,
  );
  let guess = wall - tzOffsetMs(new Date(wall), tz);
  guess = wall - tzOffsetMs(new Date(guess), tz);
  return new Date(guess);
}

/** `YYYY-MM-DD` of `date` in `tz`. */
export function localDayKey(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** The instant of local midnight starting the day that contains `date`. */
export function startOfLocalDay(date: Date, tz: string): Date {
  const p = zonedParts(date, tz);
  return zonedToUtc({ year: p.year, month: p.month, day: p.day }, tz);
}

/** The instant of the next local midnight after `date`. */
export function startOfNextLocalDay(date: Date, tz: string): Date {
  const p = zonedParts(date, tz);
  return zonedToUtc({ year: p.year, month: p.month, day: p.day + 1 }, tz);
}

/** Minutes since local midnight. */
export function localMinuteOfDay(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  return p.hour * 60 + p.minute;
}

/** Parse `"HH:MM"` (00:00–23:59) into minutes since midnight, or `undefined`. */
export function parseHhMm(s: string): number | undefined {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!m) return undefined;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** `HH:MM` local time. */
export function formatHhMm(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Short local time with weekday, e.g. `"Thu 01:00"`. */
export function formatWeekdayTime(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  return `${WEEKDAYS[p.weekday] ?? '?'} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Local time as ISO 8601 with offset, e.g. `"2026-12-11T10:00:00.000+01:00"`. */
export function toIsoWithOffset(date: Date, tz: string): string {
  const p = zonedParts(date, tz);
  const offMin = Math.round(tzOffsetMs(date, tz) / 60000);
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const ms = String(date.getUTCMilliseconds()).padStart(3, '0');
  return (
    `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}` +
    `T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}.${ms}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
