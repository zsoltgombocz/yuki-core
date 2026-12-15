import { describe, expect, it } from 'vitest';
import { localDate, relativeDay, relativeLocalDay } from '../src/when.js';

const TZ = 'Europe/Budapest';
// Monday 2026-12-14, 19:00 local.
const NOW = new Date('2026-12-14T18:00:00Z');

describe('day labels', () => {
  it('names today, yesterday with its weekday, the past week and older days', () => {
    expect(relativeDay('2026-12-14T07:00:00Z', NOW, TZ)).toBe('today');
    expect(relativeDay('2026-12-13T19:00:00Z', NOW, TZ)).toBe('yesterday (Sunday)');
    expect(relativeDay('2026-12-11T12:00:00Z', NOW, TZ)).toBe('Friday, 3 days ago');
    expect(relativeDay('2026-12-01T12:00:00Z', NOW, TZ)).toBe('13 days ago');
    expect(relativeLocalDay('2026-12-13', NOW, TZ)).toBe('yesterday (Sunday)');
  });

  it('counts local days, not UTC ones: 00:30 local on Monday is Monday', () => {
    // 23:30 UTC on Sunday is 00:30 on Monday in Budapest.
    expect(localDate('2026-12-13T23:30:00Z', TZ)).toBe('2026-12-14');
    expect(relativeDay('2026-12-13T23:30:00Z', NOW, TZ)).toBe('today');
  });
});

describe('elapsed time by code', () => {
  it('minutes and hours today, the day label otherwise', async () => {
    const { agoText } = await import('../src/builder.js');
    expect(agoText('2026-12-14T17:59:40Z', NOW, TZ)).toBe('just now');
    expect(agoText('2026-12-14T17:43:00Z', NOW, TZ)).toBe('17 min ago');
    expect(agoText('2026-12-14T15:55:00Z', NOW, TZ)).toBe('2 h 5 min ago');
    expect(agoText('2026-12-14T16:00:00Z', NOW, TZ)).toBe('2 h ago');
    expect(agoText('2026-12-13T21:00:00Z', NOW, TZ)).toBe('yesterday (Sunday)');
  });
});
