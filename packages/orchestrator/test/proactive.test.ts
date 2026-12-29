import { describe, expect, it } from 'vitest';
import { privateTo } from '@yuki/memory';
import { OWNER, TAYLOR, dmLane, world } from './harness.js';

// 2026-12-11 is in CET (UTC+1): local HH:MM = UTC + 1h.
const local = (hhmm: string, day = '2026-12-11') => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return new Date(
    Date.parse(`${day}T00:00:00.000Z`) + (h - 1) * 3600_000 + m * 60_000,
  ).toISOString();
};

describe('self-initiated proactive requests', () => {
  it('approves when no rule applies and turns it into a proactive DM turn', async () => {
    const w = world({ start: local('14:00') });
    const e = await w.proactive({ person: OWNER.id, reason: 'found a JWST paper', origin: 'self' });
    expect(w.started[0]?.turn).toMatchObject({
      kind: 'proactive',
      lane: dmLane(OWNER),
      person: { id: OWNER.id, name: 'Morgan' },
      proactive: { origin: 'self', reasons: ['found a JWST paper'] },
    });
    expect(w.decisions()).toEqual([
      expect.objectContaining({ eventId: e.id, rule: 'approved', outcome: 'approved' }),
    ]);
    await w.finishAll();
    expect(w.status(e.id)).toBe('done');
  });

  it('rejects in quiet mode, within 15 min of lane activity, and within 60 min of the last self message — each logged with its rule', async () => {
    const w = world({ start: local('14:00'), runMs: 1000 });
    w.orchestrator.command({ name: 'mode', mode: 'quiet' }, 'cli');
    const q = await w.proactive({ person: OWNER.id, reason: 'q', origin: 'self' });
    w.orchestrator.command({ name: 'mode', mode: 'private' }, 'cli');

    await w.dm(TAYLOR, 'szia');
    await w.advance(10 * 60_000);
    const active = await w.proactive({ person: TAYLOR.id, reason: 'a', origin: 'self' });

    const first = await w.proactive({ person: OWNER.id, reason: 'first', origin: 'self' });
    await w.advance(30 * 60_000);
    const gap = await w.proactive({ person: OWNER.id, reason: 'gap', origin: 'self' });

    expect(w.decisions().map((d) => [d.eventId, d.rule, d.outcome])).toEqual([
      [q.id, 'quiet_mode', 'rejected'],
      [active.id, 'conversation_active', 'rejected'],
      [first.id, 'approved', 'approved'],
      [gap.id, 'min_gap', 'rejected'],
    ]);
    await w.advance(16 * 60_000); // 46 min after "first"
    const gap2 = await w.proactive({ person: OWNER.id, reason: 'gap2', origin: 'self' });
    expect(w.decisions().at(-1)).toMatchObject({
      eventId: gap2.id,
      rule: 'min_gap',
      outcome: 'rejected',
      detail: 'last self-initiated message 46 min ago',
    });
    await w.advance(15 * 60_000);
    const ok = await w.proactive({ person: OWNER.id, reason: 'ok now', origin: 'self' });
    expect(w.decisions().at(-1)).toMatchObject({ eventId: ok.id, rule: 'approved' });
    expect([q, active, gap, gap2].map((e) => w.status(e.id))).toEqual([
      'dropped',
      'dropped',
      'dropped',
      'dropped',
    ]);
  });

  it('outreach: reduced allows one approval per day', async () => {
    const w = world({ start: local('09:00'), outreach: 'reduced', runMs: 1000 });
    await w.proactive({ person: TAYLOR.id, reason: 'one', origin: 'self' });
    await w.advance(3 * 3600_000);
    await w.proactive({ person: TAYLOR.id, reason: 'two', origin: 'self' });
    expect(w.decisions().map((d) => d.rule)).toEqual(['approved', 'outreach_reduced']);
    await w.until(local('10:00', '2026-12-12'));
    await w.proactive({ person: TAYLOR.id, reason: 'next day', origin: 'self' });
    expect(w.decisions().at(-1)?.rule).toBe('approved');
  });

  it('min-gap history survives a restart', async () => {
    const w = world({ start: local('14:00'), runMs: 1000 });
    await w.proactive({ person: OWNER.id, reason: 'a', origin: 'self' });
    await w.advance(20 * 60_000);
    const again = world({ db: w.db, start: local('14:20') });
    await again.proactive({ person: OWNER.id, reason: 'b', origin: 'self' });
    expect(again.decisions()[0]?.rule).toBe('min_gap');
  });
});

describe('outreach: disabled', () => {
  it('drops everything self-initiated, also in quiet hours, but delivers requested reminders', async () => {
    const w = world({ start: local('02:00'), outreach: 'disabled' });
    const self = await w.proactive({ person: TAYLOR.id, reason: 'idea', origin: 'self' });
    expect(w.status(self.id)).toBe('dropped');
    expect(w.decisions()[0]).toMatchObject({ rule: 'outreach_disabled', outcome: 'rejected' });
    const req = await w.proactive({
      person: TAYLOR.id,
      reason: 'wake up',
      origin: 'requested',
      requested_by: TAYLOR.id,
    });
    expect(w.started.map((r) => r.turn.eventIds)).toEqual([[req.id]]);
  });

  it('a person without a stored setting is disabled, the owner enabled', async () => {
    const w = world({ start: local('14:00') });
    w.persons.ensure('discord:333333333333333333', 'Pista');
    await w.proactive({ person: 'discord:333333333333333333', reason: 'x', origin: 'self' });
    await w.proactive({ person: OWNER.id, reason: 'y', origin: 'self' });
    expect(w.decisions().map((d) => d.rule)).toEqual(['outreach_disabled', 'approved']);
  });
});

describe('quiet hours (00:00–06:00)', () => {
  // The orchestrator keeps no timer for a self-initiated request any more: it is turned
  // down with its rule and when it could go, and the mind's loop decides again then.
  it('turns self requests down with the quiet-hours end and reports them to the caller', async () => {
    const rejected: { eventId: string; rule: string; retryAtMs: number }[] = [];
    const w = world({ start: local('01:00'), onSelfInitiatedRejected: (r) => rejected.push(r) });
    const a = await w.proactive({ person: OWNER.id, reason: 'comet news', origin: 'self' });
    expect(w.decisions()).toMatchObject([
      { eventId: a.id, rule: 'quiet_hours', outcome: 'rejected', retryAt: local('06:00') },
    ]);
    expect(rejected).toEqual([
      expect.objectContaining({
        eventId: a.id,
        rule: 'quiet_hours',
        retryAtMs: Date.parse(local('06:00')),
      }),
    ]);
    expect(w.status(a.id)).toBe('dropped');
    await w.until(local('06:30'));
    expect(w.started).toHaveLength(0);
  });

  it('a conversation that started before a self message goes out stops it at send', async () => {
    const rejected: { rule: string; retryAtMs: number }[] = [];
    const w = world({ start: local('14:00'), onSelfInitiatedRejected: (r) => rejected.push(r) });
    // A running DM turn holds the lane; the self message waits behind it.
    await w.dm(OWNER, 'hmm');
    await w.advance(4000);
    const e = await w.proactive({ person: OWNER.id, reason: 'idea', origin: 'self' });
    expect(w.decisions().at(-1)).toMatchObject({ eventId: e.id, rule: 'conversation_active' });
    expect(rejected[0]?.rule).toBe('conversation_active');
  });
});

describe('requested reminders', () => {
  it('are delivered at the requested time even during quiet hours and do not count toward the gap', async () => {
    const w = world({ start: local('00:30'), runMs: 1000 });
    const r = await w.proactive({
      person: OWNER.id,
      reason: 'go to bed',
      origin: 'requested',
      requested_by: OWNER.id,
    });
    expect(w.started[0]?.turn).toMatchObject({
      kind: 'proactive',
      proactive: { origin: 'requested', requestedBy: OWNER.id },
    });
    expect(w.decisions()[0]).toMatchObject({ eventId: r.id, rule: 'approved_requested' });
    await w.until(local('10:00'));
    await w.proactive({
      person: OWNER.id,
      reason: 'stretch',
      origin: 'requested',
      requested_by: OWNER.id,
    });
    await w.advance(20 * 60_000);
    await w.proactive({ person: OWNER.id, reason: 'self idea', origin: 'self' });
    expect(w.decisions().map((d) => d.rule)).toEqual([
      'approved_requested',
      'approved_requested',
      'approved',
    ]);
  });

  it('a requested_by that does not match the recipient is rejected', async () => {
    const w = world({ start: local('10:00') });
    const e = await w.proactive({
      person: TAYLOR.id,
      reason: 'x',
      origin: 'requested',
      requested_by: OWNER.id,
    });
    expect(w.status(e.id)).toBe('dropped');
    expect(w.decisions()[0]).toMatchObject({ rule: 'requested_by_mismatch', outcome: 'rejected' });
    expect(w.started).toHaveLength(0);
  });

  it('carries the late flag', async () => {
    const w = world({ start: local('10:00') });
    await w.proactive({
      person: OWNER.id,
      reason: 'x',
      origin: 'requested',
      requested_by: OWNER.id,
      late: true,
    });
    expect(w.started[0]?.turn.proactive?.late).toBe(true);
  });
});

describe('enrichment', () => {
  const enrich = (w: ReturnType<typeof world>, causation: string) =>
    w.publish({
      kind: 'enrichment_ready',
      source: 'internal',
      channel: dmLane(OWNER),
      addressed: false,
      causation,
      visibility: privateTo(OWNER.id),
      meta: { summary: 'looked it up' },
    });

  it('enqueues a follow-up turn in the same lane', async () => {
    const w = world({ runMs: 1000 });
    const m = await w.dm(OWNER, 'mikor indul a starship?');
    await w.advance(6000);
    const e = await enrich(w, m.id);
    expect(w.started[1]?.turn).toMatchObject({
      kind: 'enrichment',
      lane: dmLane(OWNER),
      enrichment: { causation: m.id, summary: 'looked it up' },
    });
    await w.advance(1000);
    expect(w.status(e.id)).toBe('done');
  });

  it('is dropped after its TTL', async () => {
    const w = world({ runMs: 1000 });
    const m = await w.dm(OWNER, 'q');
    await w.advance(125_000);
    const e = await enrich(w, m.id);
    expect(w.status(e.id)).toBe('expired');
    expect(w.notices).toContainEqual({
      type: 'enrichment_dropped',
      eventId: e.id,
      reason: 'ttl passed',
    });
  });

  it('is dropped when the lane moved on by more than 3 turns', async () => {
    const w = world({ runMs: 500 });
    const m = await w.dm(OWNER, 'q0');
    await w.advance(5000);
    for (let i = 1; i <= 4; i++) {
      await w.dm(OWNER, `q${String(i)}`);
      await w.advance(5000);
    }
    const e = await enrich(w, m.id);
    expect(w.status(e.id)).toBe('expired');
    expect(w.notices.at(-1)).toEqual({
      type: 'enrichment_dropped',
      eventId: e.id,
      reason: 'lane moved on',
    });
  });
});

describe('heartbeat initiative requests', () => {
  it('go through the normal rules; every decision is marked as an initiative for the activity log', async () => {
    const w = world({ start: local('14:00'), runMs: 1000 });
    const e = await w.proactive({
      person: OWNER.id,
      reason: 'initiative',
      origin: 'self',
      initiative: true,
      draft: 'the JWST exomoon paper',
    });
    expect(w.started[0]?.turn).toMatchObject({
      kind: 'proactive',
      lane: dmLane(OWNER),
      proactive: { origin: 'self', reasons: ['initiative'] },
    });
    expect(w.decisions()).toEqual([
      expect.objectContaining({
        eventId: e.id,
        rule: 'approved',
        outcome: 'approved',
        initiative: true,
      }),
    ]);
    await w.finishAll();
    const again = await w.proactive({
      person: OWNER.id,
      reason: 'initiative',
      origin: 'self',
      initiative: true,
    });
    expect(w.decisions().at(-1)).toMatchObject({
      eventId: again.id,
      rule: 'conversation_active',
      outcome: 'rejected',
      initiative: true,
    });
    // A request from send_message is not an initiative.
    const plain = await w.proactive({ person: TAYLOR.id, reason: 'x', origin: 'self' });
    expect(w.decisions().find((d) => d.eventId === plain.id)).not.toHaveProperty('initiative');
  });
});

describe('self-initiated requests during an activity', () => {
  it('is turned down until the activity they told her about ends', async () => {
    const end = Date.parse(local('16:30'));
    const rejected: { rule: string; retryAtMs: number }[] = [];
    const w = world({
      start: local('14:00'),
      runMs: 1000,
      activityUntil: (person, nowMs) => (person === OWNER.id && nowMs < end ? end : undefined),
      onSelfInitiatedRejected: (r) => rejected.push(r),
    });
    const e = await w.proactive({ person: OWNER.id, reason: 'how is the movie', origin: 'self' });
    expect(w.decisions()).toMatchObject([
      { eventId: e.id, rule: 'activity_running', outcome: 'rejected' },
    ]);
    expect(rejected).toEqual([
      expect.objectContaining({ rule: 'activity_running', retryAtMs: end }),
    ]);
    await w.advance(3 * 3600_000);
    expect(w.started).toHaveLength(0);
    const again = await w.proactive({ person: OWNER.id, reason: 'how was it', origin: 'self' });
    expect(w.decisions().at(-1)).toMatchObject({ eventId: again.id, rule: 'approved' });
  });

  it('hands over finished work they asked for even while they are busy or talking', async () => {
    const end = Date.parse(local('16:30'));
    const w = world({
      start: local('14:00'),
      runMs: 1000,
      activityUntil: (person, nowMs) => (person === OWNER.id && nowMs < end ? end : undefined),
    });
    const deliver = {
      kind: 'deliver' as const,
      deliver: { ids: ['d1'], title: 'The list', body: 'one, two, three' },
    };
    const busy = await w.proactive({
      person: OWNER.id,
      reason: 'hand it over',
      origin: 'self',
      outreach: deliver,
    });
    expect(w.decisions().at(-1)).toMatchObject({ eventId: busy.id, rule: 'approved' });
    await w.finishAll();
    // Right after her message the lane is active: a plain check-in waits, the work does not.
    const plain = await w.proactive({ person: OWNER.id, reason: 'hi', origin: 'self' });
    expect(w.decisions().at(-1)).toMatchObject({ eventId: plain.id, rule: 'activity_running' });
  });
});
