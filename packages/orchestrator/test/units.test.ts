import { describe, expect, it } from 'vitest';
import {
  inQuietHours,
  nextQuietEnd,
  parseCommandText,
  parseQuietHours,
  priorityAt,
} from '../src/index.js';

const TZ = 'Europe/Budapest';

describe('quiet hours', () => {
  const q = parseQuietHours({ start: '00:00', end: '06:00' });
  it('checks the local time', () => {
    expect(inQuietHours(q, new Date('2026-12-10T23:30:00Z'), TZ)).toBe(true); // 00:30 local
    expect(inQuietHours(q, new Date('2026-12-11T05:00:00Z'), TZ)).toBe(false); // 06:00 local
    expect(inQuietHours(q, new Date('2026-12-10T22:59:00Z'), TZ)).toBe(false); // 23:59 local
  });
  it('wraps past midnight', () => {
    const w = parseQuietHours({ start: '22:00', end: '07:00' });
    expect(inQuietHours(w, new Date('2026-12-10T21:30:00Z'), TZ)).toBe(true);
    expect(inQuietHours(w, new Date('2026-12-11T05:30:00Z'), TZ)).toBe(true);
    expect(inQuietHours(w, new Date('2026-12-11T06:30:00Z'), TZ)).toBe(false);
  });
  it('finds the next end, also across DST', () => {
    expect(nextQuietEnd(q, new Date('2026-12-11T01:00:00Z'), TZ).toISOString()).toBe(
      '2026-12-11T05:00:00.000Z',
    );
    expect(nextQuietEnd(q, new Date('2026-12-11T05:00:00Z'), TZ).toISOString()).toBe(
      '2026-12-12T05:00:00.000Z',
    );
    // 2027-03-28: CET → CEST at 02:00
    expect(nextQuietEnd(q, new Date('2027-03-27T23:30:00Z'), TZ).toISOString()).toBe(
      '2027-03-28T04:00:00.000Z',
    );
  });
});

describe('owner command parsing', () => {
  it.each([
    ['!mode stream', { name: 'mode', mode: 'stream' }],
    ['  !status', { name: 'status' }],
    ['!pause slow', { name: 'pause', what: 'slow' }],
    ['!resume slow', { name: 'resume', what: 'slow' }],
    ['!budget', { name: 'budget' }],
    ['!forget 01ABC', { name: 'forget', memoryId: '01ABC' }],
  ])('%s', (text, expected) => {
    expect(parseCommandText(text)).toEqual(expected);
  });
  it('reports usage errors', () => {
    expect(parseCommandText('!mode loud')).toEqual({ error: 'usage: !mode private|stream|quiet' });
    expect(parseCommandText('!pause fast')).toEqual({ error: 'usage: !pause slow' });
  });
});

describe('priority', () => {
  it('decays freshness linearly to the expiry', () => {
    const t = { basePriority: 0.8, tsMs: 0, expiresAtMs: 1000 };
    expect(priorityAt(t, 0)).toBe(0.8);
    expect(priorityAt(t, 500)).toBeCloseTo(0.4);
    expect(priorityAt(t, 2000)).toBe(0);
    expect(priorityAt({ basePriority: 1, tsMs: 0, expiresAtMs: null }, 1e9)).toBe(1);
  });
});
