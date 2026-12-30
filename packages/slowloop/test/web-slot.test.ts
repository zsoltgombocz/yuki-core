import { createFakeClock, unwrap } from '@yuki/kernel';
import { createJobRepository, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createWebSlot } from '../src/index.js';

/** Budapest is UTC+1 in December: 10:00Z is 11:00 local. Quiet hours 00–06 local. */
function setup(perDay = 10, perHour?: number) {
  const clock = createFakeClock('2026-12-20T10:05:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const jobs = createJobRepository(db, { clock });
  const quietAt = (d: Date): boolean => {
    const h = (d.getUTCHours() + 1) % 24;
    return h < 6;
  };
  const slot = createWebSlot({
    jobs,
    clock,
    timezone: 'Europe/Budapest',
    quietAt,
    perDay,
    ...(perHour !== undefined ? { perHour } : {}),
  });
  return { clock, slot, jobs };
}

describe('web slot', () => {
  it('one use per clock hour; the next one opens at the top of the next hour', () => {
    const s = setup();
    const id = s.slot.take({ by: 'mind', kind: 'research', node: 'N1', title: 'Tides' });
    expect(id).toBeDefined();
    expect(s.slot.take({ by: 'heartbeat', kind: 'discovery' })).toBeUndefined();
    expect(s.slot.status()).toMatchObject({
      free: false,
      reason: 'used',
      used: { by: 'mind', node: 'N1', status: 'running' },
      usedToday: 1,
      nextAt: '2026-12-20T11:00:00.000Z',
    });
    s.slot.finish(id ?? '');
    expect(s.slot.status().used?.status).toBe('done');
    expect(s.slot.describe((n) => (n === 'N1' ? 'Tides' : undefined))).toBe(
      'No web this hour: this hour\'s reading went to "Tides". Next web hour at 12:00.',
    );
    // A compartment that may not see the question does not get its title.
    expect(s.slot.describe(() => undefined)).toBe(
      "No web this hour: this hour's reading is already taken. Next web hour at 12:00.",
    );
    s.clock.advance(55 * 60_000);
    expect(s.slot.status()).toMatchObject({ free: true, usedToday: 1 });
  });

  it('with several runs an hour, a follow-up reads at once until the hour is full', () => {
    const s = setup(10, 3);
    const first = s.slot.take({ by: 'mind', kind: 'research', node: 'N1', title: 'Tides' });
    s.slot.finish(first ?? '');
    expect(s.slot.status()).toMatchObject({ free: true, usedToday: 1 });
    expect(s.slot.take({ by: 'mind', kind: 'research', node: 'N2' })).toBeDefined();
    // A given-back run frees its place in the hour.
    s.slot.giveBack(s.slot.take({ by: 'heartbeat', kind: 'discovery' }) ?? '');
    expect(s.slot.take({ by: 'heartbeat', kind: 'discovery' })).toBeDefined();
    expect(s.slot.take({ by: 'mind', kind: 'research', node: 'N3' })).toBeUndefined();
    expect(s.slot.status()).toMatchObject({
      free: false,
      reason: 'used',
      used: { by: 'heartbeat', kind: 'discovery' },
      usedToday: 3,
      nextAt: '2026-12-20T11:00:00.000Z',
    });
    s.clock.advance(55 * 60_000);
    expect(s.slot.status()).toMatchObject({ free: true, usedToday: 3 });
  });

  it('the daily cap counts runs, not hours', () => {
    const s = setup(2, 3);
    s.slot.take({ by: 'mind', kind: 'discovery' });
    s.slot.take({ by: 'mind', kind: 'discovery' });
    expect(s.slot.status()).toMatchObject({ free: false, reason: 'daily_cap', usedToday: 2 });
  });

  it('a given-back use counts for nothing; the daily cap and quiet hours close the slot', () => {
    const s = setup(2);
    s.slot.giveBack(s.slot.take({ by: 'mind', kind: 'discovery' }) ?? '');
    expect(s.slot.status()).toMatchObject({ free: true, usedToday: 0 });
    s.slot.take({ by: 'mind', kind: 'discovery' });
    s.clock.advance(60 * 60_000);
    s.slot.take({ by: 'heartbeat', kind: 'discovery' });
    s.clock.advance(60 * 60_000);
    // The day's two are used: the next opens after quiet hours tomorrow (06:00 local).
    expect(s.slot.status()).toMatchObject({
      free: false,
      reason: 'daily_cap',
      nextAt: '2026-12-21T05:00:00.000Z',
    });
    expect(s.slot.describe(() => undefined)).toContain('Next web hour at tomorrow 06:00');
    s.clock.set(new Date('2026-12-21T02:30:00.000Z'));
    expect(s.slot.status()).toMatchObject({ free: false, reason: 'quiet_hours' });
  });

  it('after a restart, uses left running are interrupted and their curiosity is queued', () => {
    const s = setup();
    s.slot.take({ by: 'heartbeat', kind: 'research', node: 'N7', title: 'Salt' });
    expect(s.slot.recover()).toEqual(['N7']);
    expect(s.slot.status()).toMatchObject({ free: true, usedToday: 0, queued: 'N7' });
    expect(s.slot.describe((id) => (id === 'N7' ? 'Salt' : undefined))).toBe(
      'The web is open this hour (0 of 10 web runs used today); planned for it: "Salt".',
    );
    expect(s.slot.recover()).toEqual([]);
    // Research on the planned curiosity uses up the plan.
    s.slot.take({ by: 'mind', kind: 'research', node: 'N7' });
    expect(s.slot.status().queued).toBeNull();
  });

  it('is off with no slots a day', () => {
    expect(setup(0).slot.status()).toMatchObject({ free: false, reason: 'off' });
  });
});
