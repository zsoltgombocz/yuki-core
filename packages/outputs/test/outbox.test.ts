import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  err,
  ok,
  unwrap,
} from '@yuki/kernel';
import { PUBLIC, createOutboxRepository, migrate, openDatabase, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createOutbox,
  type Delivered,
  type OutboxNotice,
  type OutputError,
  type TextSink,
  type YukiOutput,
} from '../src/index.js';

const DM = 'discord:dm:1';
const CH = 'discord:ch:2';
const transient: OutputError = {
  code: 'send_failed',
  message: 'Connect Timeout Error',
  retryable: true,
};

/** An inner sink whose answers are scripted per call; records what it was asked to send. */
function scriptedSink() {
  const answers: ('ok' | 'fail' | 'permanent' | { partial: string[]; rest: string })[] = [];
  const calls: { at: number; channel: string; text: string }[] = [];
  let n = 0;
  return {
    answers,
    calls,
    sink: (clock: { nowMs(): number }): TextSink => ({
      kind: 'text',
      typing: () => () => undefined,
      deliver(out) {
        calls.push({ at: clock.nowMs(), channel: out.channel, text: out.text });
        const a = answers.shift() ?? 'ok';
        if (a === 'ok')
          return Promise.resolve(
            ok({
              platformMessageIds: [`p${String(++n)}`],
              ...(out.attachments !== undefined ? { attached: [...out.attachments] } : {}),
            }),
          );
        if (a === 'fail') return Promise.resolve(err(transient));
        if (a === 'permanent')
          return Promise.resolve(
            err({ code: 'send_failed' as const, message: 'Missing Access', retryable: false }),
          );
        return Promise.resolve(
          err({ ...transient, partial: { platformMessageIds: a.partial, remainingText: a.rest } }),
        );
      },
    }),
  };
}

function setup(db = openDatabase(':memory:'), clock = createFakeClock('2026-12-12T10:27:16Z')) {
  const ids = createIdGenerator({ clock });
  unwrap(migrate(db, { clock }));
  const script = scriptedSink();
  const notices: OutboxNotice[] = [];
  const delivered: { out: YukiOutput; d: Delivered }[] = [];
  const failed: { out: YukiOutput; error: string }[] = [];
  const outbox = createOutbox({
    inner: script.sink(clock),
    store: createOutboxRepository(db, { clock, ids }),
    clock,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
    onDelivered: (out, d) => delivered.push({ out, d }),
    onFailed: (out, error) => failed.push({ out, error }),
  });
  outbox.start();
  const t0 = clock.nowMs();
  const out = (text: string, channel = DM): YukiOutput => ({
    runId: `run-${text}`,
    channel,
    audience: channel === DM ? privateTo('discord:1') : PUBLIC,
    text,
    record: { sessionId: 's1', label: privateTo('discord:1'), eventIds: ['e1'] },
  });
  /**
   * Advance event by event: jump to each armed retry timer, fire it, and wait for its delivery
   * to settle through `flush()`, then move to the target. The number of steps depends only on
   * the timers, never on wall time (a 1 s stepping loop took ~0.7 s of real time and could hit
   * the test timeout under load).
   */
  const advance = async (ms: number) => {
    const target = clock.nowMs() + ms;
    for (let due = clock.nextDueAt(); due !== undefined && due <= target; due = clock.nextDueAt()) {
      await clock.runNext();
      await outbox.flush();
    }
    await clock.advanceAsync(target - clock.nowMs());
    await outbox.flush();
  };
  return { db, clock, outbox, script, notices, delivered, failed, out, advance, t0 };
}

describe('outbox', () => {
  it('a transient failure is queued and delivered on retry, then stored', async () => {
    const s = setup();
    s.script.answers.push('fail', 'ok');
    const r = await s.outbox.deliver(s.out('hello'));
    expect(r).toEqual({ ok: true, value: { platformMessageIds: [], queued: true } });
    expect(s.delivered).toEqual([]);
    await s.advance(5000);
    expect(s.script.calls.map((c) => c.at - s.t0)).toEqual([0, 5000]);
    expect(s.delivered).toHaveLength(1);
    expect(s.delivered[0]?.d.platformMessageIds).toEqual(['p1']);
    expect(s.notices.map((n) => n.type)).toEqual(['delivery_queued', 'delivery_recovered']);
  });

  it('her pictures survive the queue and are reported as sent when the retry goes out', async () => {
    const s = setup();
    s.script.answers.push('fail', 'ok');
    await s.outbox.deliver({ ...s.out('here it is'), attachments: ['media/2027-01-01-a.png'] });
    await s.advance(5000);
    expect(s.delivered[0]?.out.attachments).toEqual(['media/2027-01-01-a.png']);
    expect(s.delivered[0]?.d.attached).toEqual(['media/2027-01-01-a.png']);
  });

  it('backs off 5 s, 20 s, 60 s, then every 2 min; gives up after 15 min with an alert', async () => {
    const s = setup();
    for (let i = 0; i < 20; i++) s.script.answers.push('fail');
    await s.outbox.deliver(s.out('lost?'));
    await s.advance(20 * 60_000);
    expect(s.script.calls.map((c) => (c.at - s.t0) / 1000)).toEqual([
      0, 5, 25, 85, 205, 325, 445, 565, 685, 805,
    ]);
    expect(s.failed).toHaveLength(1);
    expect(s.notices.at(-1)).toMatchObject({ type: 'delivery_failed', attempts: 10, channel: DM });
    expect(s.delivered).toEqual([]);
  });

  it('newer replies in the lane wait behind a queued one and keep their order; other lanes go on', async () => {
    const s = setup();
    s.script.answers.push('fail', 'ok', 'ok', 'ok');
    await s.outbox.deliver(s.out('first'));
    const second = await s.outbox.deliver(s.out('second'));
    expect(second.ok && second.value.queued).toBe(true);
    await s.outbox.deliver(s.out('elsewhere', CH)); // another lane: sent right away
    await s.advance(5000);
    expect(s.script.calls.map((c) => c.text)).toEqual(['first', 'elsewhere', 'first', 'second']);
    expect(s.delivered.map((d) => d.out.text)).toEqual(['first', 'second']);
  });

  it('a permanent failure is not queued', async () => {
    const s = setup();
    s.script.answers.push('permanent');
    const r = await s.outbox.deliver(s.out('nope'));
    expect(r.ok).toBe(false);
    await s.advance(60_000);
    expect(s.script.calls).toHaveLength(1);
  });

  it('survives a restart', async () => {
    const a = setup();
    a.script.answers.push('fail');
    await a.outbox.deliver(a.out('after restart'));
    a.outbox.stop();
    const b = setup(a.db, a.clock);
    await b.advance(5000);
    expect(b.script.calls.map((c) => c.text)).toEqual(['after restart']);
    expect(b.delivered.map((d) => d.out.text)).toEqual(['after restart']);
  });

  it('after a partial send only the rest is retried; ids are kept', async () => {
    const s = setup();
    s.script.answers.push({ partial: ['p-a'], rest: 'part two' }, 'ok');
    await s.outbox.deliver(s.out('part one part two'));
    await s.advance(5000);
    expect(s.script.calls.map((c) => c.text)).toEqual(['part one part two', 'part two']);
    expect(s.delivered[0]?.d.platformMessageIds).toEqual(['p-a', 'p1']);
    expect(s.delivered[0]?.out.text).toBe('part one part two'); // stored whole
  });
});
