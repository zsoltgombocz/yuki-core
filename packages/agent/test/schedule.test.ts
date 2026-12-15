import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { TAYLOR, MORGAN, setup } from './helpers.js';

describe('schedule_once', () => {
  it('sets requested_by from the turn author and confirms the local time in code format', async () => {
    const s = setup();
    const r = await s.call(
      'schedule_once',
      { at: '2026-12-12T01:00:00+01:00', note: 'go to bed', requested: true },
      s.dmCtx(),
    );
    expect(r.content).toMatch(
      /^Reminder \w+ set for Sat 01:00 \(2026-12-12, Europe\/Budapest\)\.$/,
    );
    expect(s.reminders.listPending()[0]).toMatchObject({
      origin: 'requested',
      requestedBy: MORGAN.id,
      personId: MORGAN.id,
      visibility: privateTo(MORGAN.id),
    });
  });

  it('ignores any attempt to name a different requester', async () => {
    const s = setup();
    const r = await s.call(
      'schedule_once',
      { at: '2026-12-12T01:00:00+01:00', note: 'x', requested: true, requested_by: TAYLOR.id },
      s.dmCtx(),
    );
    expect(JSON.parse(r.content).error.code).toBe('invalid_arguments');
  });

  it('rejects requested reminders from slow-loop runs', async () => {
    const s = setup();
    const r = await s.call(
      'schedule_once',
      { at: '2026-12-11T12:00:00+01:00', note: 'x', requested: true },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(JSON.parse(r.content).error.code).toBe('not_requested');
  });

  it.each([
    ['past', '2026-12-11T09:00:00+01:00', 'time_in_past'],
    ['too far', '2027-02-11T09:00:00+01:00', 'time_too_far'],
    ['no offset', '2026-12-12T01:00:00', 'invalid_arguments'],
    ['garbage', 'tomorrow-ish', 'invalid_arguments'],
  ])('returns a structured error for a %s time', async (_n, at, code) => {
    const s = setup();
    const r = await s.call('schedule_once', { at, note: 'x', requested: true }, s.dmCtx());
    expect(JSON.parse(r.content).error.code).toBe(code);
  });

  it('limits pending reminders to 20', async () => {
    const s = setup();
    for (let i = 0; i < 20; i++) {
      const r = await s.call(
        'schedule_once',
        { at: '2026-12-12T01:00:00+01:00', note: `n${String(i)}`, requested: false },
        s.dmCtx(),
      );
      expect(r.ok).toBe(true);
    }
    const r = await s.call(
      'schedule_once',
      { at: '2026-12-12T01:00:00+01:00', note: 'one more', requested: false },
      s.dmCtx(),
    );
    expect(JSON.parse(r.content).error.code).toBe('too_many_reminders');
  });
});

describe('schedule_list and schedule_cancel', () => {
  it('only see reminders visible to the run audience', async () => {
    const s = setup();
    await s.call(
      'schedule_once',
      { at: '2026-12-12T01:00:00+01:00', note: 'morgan bedtime', requested: true },
      s.dmCtx(MORGAN),
    );
    await s.call(
      'schedule_once',
      { at: '2026-12-12T02:00:00+01:00', note: 'taylor thing', requested: true },
      s.dmCtx(TAYLOR),
    );
    const z = await s.call('schedule_list', {}, s.dmCtx(MORGAN));
    expect(z.content).toContain('morgan bedtime');
    expect(z.content).not.toContain('taylor thing');
    const pub = await s.call('schedule_list', {}, s.ctx(PUBLIC));
    expect(pub.content).toBe('No pending reminders.');
    const jid = s.reminders.listVisible(privateTo(TAYLOR.id))[0]?.id ?? '';
    const cancel = await s.call('schedule_cancel', { id: jid }, s.dmCtx(MORGAN));
    expect(JSON.parse(cancel.content).error.code).toBe('not_found');
    expect((await s.call('schedule_cancel', { id: jid }, s.dmCtx(TAYLOR))).ok).toBe(true);
  });
});

describe('reminder delivery', () => {
  it('fires due reminders as proactive requests', async () => {
    const s = setup();
    s.reminderService.start();
    await s.call(
      'schedule_once',
      { at: '2026-12-11T10:30:00+01:00', note: 'stretch', requested: true },
      s.dmCtx(),
    );
    await s.clock.advanceAsync(29 * 60_000);
    expect(s.published).toHaveLength(0);
    await s.clock.advanceAsync(60_000);
    await s.bus.drain();
    expect(s.published[0]).toMatchObject({
      kind: 'proactive_request',
      visibility: privateTo(MORGAN.id),
      meta: { person: MORGAN.id, origin: 'requested', requested_by: MORGAN.id, reason: 'stretch' },
    });
    expect(s.published[0]?.meta).not.toHaveProperty('late');
    expect(s.reminders.listPending()).toEqual([]);
  });

  it('survive a restart; a missed requested reminder is delivered on startup with a late note', async () => {
    const db = openDatabase(':memory:');
    const before = setup({ db, start: '2026-12-11T09:00:00Z' });
    await before.call(
      'schedule_once',
      { at: '2026-12-11T10:30:00+01:00', note: 'go to bed', requested: true },
      before.dmCtx(),
    );
    await before.call(
      'schedule_once',
      { at: '2026-12-12T09:00:00+01:00', note: 'tomorrow', requested: true },
      before.dmCtx(),
    );
    // daemon is down from 10:05 to 11:00 local
    const after = setup({ db, start: '2026-12-11T10:00:00Z' });
    after.reminderService.start();
    await after.bus.drain();
    expect(after.published).toHaveLength(1);
    expect(after.published[0]?.meta).toMatchObject({
      reason: 'go to bed',
      late: true,
      origin: 'requested',
    });
    expect(after.reminders.listPending().map((r) => r.note)).toEqual(['tomorrow']);
    expect(after.notices).toContainEqual({
      type: 'reminder_fired',
      id: expect.any(String),
      origin: 'requested',
      late: true,
    });
  });

  it('a reminder created in a private run cannot target someone else', async () => {
    const s = setup();
    s.memories.write({ kind: 'note', content: 'x' }, createTaint(privateTo(MORGAN.id)));
    const r = await s.call(
      'schedule_once',
      { at: '2026-12-11T12:00:00+01:00', note: 'x', requested: false },
      s.dmCtx(MORGAN, { taint: createTaint(privateTo(MORGAN.id)), turnAuthor: TAYLOR }),
    );
    expect(JSON.parse(r.content).error.code).toBe('visibility');
  });
});
