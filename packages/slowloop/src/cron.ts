import { err, ok, zonedParts, zonedToUtc, type Result } from '@yuki/kernel';

/** A parsed 5-field cron expression (minute hour day-of-month month day-of-week). */
export type Cron = {
  source: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** Day-of-month and day-of-week both restricted: either may match (classic cron). */
  dayOr: boolean;
};

const FIELDS: [name: string, min: number, max: number][] = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 7],
];

function parseField(raw: string, min: number, max: number): Set<number> | string {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) return `bad item "${part}"`;
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (step < 1) return `bad step in "${part}"`;
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      lo = Number(m[2]);
      hi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi)
      return `"${part}" is out of range ${String(min)}-${String(max)}`;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

/** Parse a 5-field cron expression (`*`, lists, ranges, steps; Sunday is 0 or 7). */
export function parseCron(source: string): Result<Cron, { code: 'bad_cron'; message: string }> {
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5) return err({ code: 'bad_cron', message: `${source}: needs 5 fields` });
  const sets: Set<number>[] = [];
  for (const [i, [name, min, max]] of FIELDS.entries()) {
    const r = parseField(parts[i] ?? '', min, max);
    if (typeof r === 'string')
      return err({ code: 'bad_cron', message: `${source}: ${name}: ${r}` });
    sets.push(r);
  }
  const [minutes, hours, days, months, weekdaysRaw] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  const weekdays = new Set([...weekdaysRaw].map((d) => (d === 7 ? 0 : d)));
  return ok({
    source,
    minutes,
    hours,
    days,
    months,
    weekdays,
    dayOr: parts[2] !== '*' && parts[4] !== '*',
  });
}

/** Whether a local minute (in `tz`) matches. */
function matches(c: Cron, at: Date, tz: string): boolean {
  const p = zonedParts(at, tz);
  if (!c.minutes.has(p.minute) || !c.hours.has(p.hour) || !c.months.has(p.month)) return false;
  const dom = c.days.has(p.day);
  const dow = c.weekdays.has(p.weekday);
  return c.dayOr ? dom || dow : dom && dow;
}

/** Most minutes searched for an occurrence (a little over a year). */
const SEARCH_MINUTES = 370 * 24 * 60;

/** The first occurrence strictly after `after`, in local time `tz`. */
export function nextRun(c: Cron, after: Date, tz: string): Date | undefined {
  const p = zonedParts(after, tz);
  // Start at the next whole local minute.
  let t =
    zonedToUtc(
      { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute },
      tz,
    ).getTime() + 60_000;
  for (let i = 0; i < SEARCH_MINUTES; i++, t += 60_000) {
    const d = new Date(t);
    if (matches(c, d, tz)) return d;
  }
  return undefined;
}

/** The last occurrence at or before `at`, searching back at most `withinMs`. */
export function previousRun(c: Cron, at: Date, tz: string, withinMs: number): Date | undefined {
  const p = zonedParts(at, tz);
  let t = zonedToUtc(
    { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute },
    tz,
  ).getTime();
  const stop = at.getTime() - withinMs;
  for (; t >= stop; t -= 60_000) {
    const d = new Date(t);
    if (matches(c, d, tz)) return d;
  }
  return undefined;
}
