import { describe, expect, it } from 'vitest';
import {
  formatWeekdayTime,
  isValidTimeZone,
  localDayKey,
  parseHhMm,
  startOfLocalDay,
  startOfNextLocalDay,
  toIsoWithOffset,
  zonedToUtc,
} from '../src/index.js';

const TZ = 'Europe/Budapest';

describe('time zone helpers', () => {
  it('validates zones', () => {
    expect(isValidTimeZone(TZ)).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });

  it('computes local days across midnight', () => {
    expect(localDayKey(new Date('2026-12-11T22:59:00Z'), TZ)).toBe('2026-12-11');
    expect(localDayKey(new Date('2026-12-11T23:00:00Z'), TZ)).toBe('2026-12-12');
  });

  it('converts local wall time to UTC in winter and summer', () => {
    expect(zonedToUtc({ year: 2026, month: 12, day: 12, hour: 6 }, TZ).toISOString()).toBe(
      '2026-12-12T05:00:00.000Z',
    );
    expect(zonedToUtc({ year: 2026, month: 7, day: 1, hour: 6 }, TZ).toISOString()).toBe(
      '2026-07-01T04:00:00.000Z',
    );
  });

  it('handles day boundaries around DST changes', () => {
    // 2026-03-29: clocks go 02:00 → 03:00 in Budapest
    const start = startOfLocalDay(new Date('2026-03-29T12:00:00Z'), TZ);
    expect(start.toISOString()).toBe('2026-03-28T23:00:00.000Z');
    expect(startOfNextLocalDay(start, TZ).toISOString()).toBe('2026-03-29T22:00:00.000Z');
  });

  it('formats', () => {
    const d = new Date('2026-12-11T00:00:00Z'); // Fri 01:00 local
    expect(formatWeekdayTime(d, TZ)).toBe('Fri 01:00');
    expect(toIsoWithOffset(d, TZ)).toBe('2026-12-11T01:00:00.000+01:00');
  });

  it('parses HH:MM', () => {
    expect(parseHhMm('06:00')).toBe(360);
    expect(parseHhMm('23:59')).toBe(1439);
    expect(parseHhMm('24:00')).toBeUndefined();
    expect(parseHhMm('6:00')).toBeUndefined();
  });
});
