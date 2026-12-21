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
  it('defers self requests to 06:00 and merges several for one person into one turn', async () => {
    const w = world({ start: local('01:00') });
    const a = await w.proactive({ person: OWNER.id, reason: 'comet news', origin: 'self' });
    await w.advance(3600_000);
    const b = await w.proactive({ person: OWNER.id, reason: 'song idea', origin: 'self' });
    const c = await w.proactive({ person: TAYLOR.id, reason: 'for taylor', origin: 'self' });
    expect(w.decisions().map((d) => d.outcome)).toEqual(['deferred', 'deferred', 'deferred']);
    expect(w.decisions()[0]?.retryAt).toBe(local('06:00'));
    expect(w.started).toHaveLength(0);
    await w.until(local('05:59'));
    expect(w.started).toHaveLength(0);
    await w.until(local('06:00'));
    expect(w.started).toHaveLength(2);
    const owner = w.started.find((r) => r.turn.person?.id === OWNER.id)?.turn;
    expect(owner).toMatchObject({
      kind: 'proactive',
      eventIds: [a.id, b.id],
      proactive: { reasons: ['comet news', 'song idea'] },
    });
    expect(w.started.find((r) => r.turn.person?.id === TAYLOR.id)?.turn.eventIds).toEqual([c.id]);
    expect(w.status(a.id)).toBe('dispatched'); // never dropped
  });

  it('becomes an open curiosity when the person and Yuki talked in the meantime', async () => {
    const w = world({ start: local('01:00'), runMs: 2000 });
    const e = await w.proactive({ person: OWNER.id, reason: 'ask about the gig', origin: 'self' });
    await w.until(local('05:30'));
    await w.dm(OWNER, 'korán keltem');
    await w.advance(10_000); // Yuki answers (replies are not affected by quiet hours)
    await w.until(local('06:00'));
    expect(w.started.map((r) => r.turn.kind)).toEqual(['message']);
    expect(w.status(e.id)).toBe('done');
    expect(w.decisions().at(-1)).toMatchObject({ rule: 'became_curiosity', outcome: 'curiosity' });
    const cur = w.memories.list(privateTo(OWNER.id), { kinds: ['curiosity'] });
    expect(cur).toMatchObject([
      {
        content: 'ask about the gig',
        personId: OWNER.id,
        status: 'open',
        visibility: privateTo(OWNER.id),
      },
    ]);
  });

  it('a deferred request blocked by the 60-minute rule is re-scheduled, not dropped', async () => {
    const w = world({ start: local('01:00'), runMs: 1000 });
    const e = await w.proactive({ person: OWNER.id, reason: 'deferred one', origin: 'self' });
    // a requested reminder does not count toward the gap; a self message at 05:30 would.
    // Simulate: the previous self-initiated message went out at 23:30 yesterday → irrelevant; set one at 05:20 via state.
    w.jobs.saveState('orchestrator', {
      mode: 'private',
      lastSelf: { [OWNER.id]: Date.parse(local('05:20')) },
      approvals: {},
    });
    const w2 = world({ db: w.db, store: w.store, start: local('05:40'), runMs: 1000 });
    await w2.bus.replay();
    await w2.advance(0);
    await w2.until(local('06:00'));
    expect(w2.decisions().at(-1)).toMatchObject({
      eventId: e.id,
      rule: 'min_gap',
      outcome: 'rescheduled',
      retryAt: local('06:20'),
    });
    expect(w2.started).toHaveLength(0);
    await w2.until(local('06:20'));
    expect(w2.started[0]?.turn).toMatchObject({ kind: 'proactive', eventIds: [e.id] });
  });

  it('a deferred request blocked by the 15-minute rule is re-scheduled, not dropped', async () => {
    const w = world({ start: local('01:00') });
    const e = await w.proactive({ person: OWNER.id, reason: 'deferred', origin: 'self' });
    await w.until(local('05:55'));
    // the owner writes, but the turn ends without a reply: lane activity, no conversation
    await w.dm(OWNER, 'hmm');
    await w.advance(4000);
    w.started[0]?.finish({ status: 'no_reply' });
    await w.until(local('06:00'));
    const d = w.decisions().at(-1);
    expect(d).toMatchObject({
      eventId: e.id,
      rule: 'conversation_active',
      outcome: 'rescheduled',
      retryAt: local('06:10'),
    });
    expect(w.status(e.id)).toBe('dispatched');
    await w.until(local('06:10'));
    expect(w.started[1]?.turn).toMatchObject({ kind: 'proactive', eventIds: [e.id] });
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
  it('waits until the activity they told her about ends, then goes out', async () => {
    const end = Date.parse(local('16:30'));
    const w = world({
      start: local('14:00'),
      runMs: 1000,
      activityUntil: (person, nowMs) => (person === OWNER.id && nowMs < end ? end : undefined),
    });
    const e = await w.proactive({ person: OWNER.id, reason: 'how is the movie', origin: 'self' });
    expect(w.decisions()).toMatchObject([
      { eventId: e.id, rule: 'activity_running', outcome: 'deferred' },
    ]);
    await w.advance(2 * 3600_000);
    expect(w.decisions()).toHaveLength(1);
    await w.advance(31 * 60_000);
    expect(w.decisions().at(-1)).toMatchObject({ rule: 'approved' });
  });
});
