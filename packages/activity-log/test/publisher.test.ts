import { createFakeClock, createNullLogger, flushMicrotasks, type FakeClock } from '@yuki/kernel';
import {
  createNaploRepository,
  migrate,
  openDatabase,
  type ActivityLogRepository,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createNaploPublisher,
  createNaploSummaries,
  activityLogEntryOf,
  packLines,
  type ActivityLogPublisher,
} from '../src/index.js';

const ACTIVITY_LOG = 'C-log';
const ALERTS = 'C-alerts';
const MIN = 60_000;

type Sent = { channel: string; text: string };

function setup(opts: { alerts?: boolean; maxChars?: number; fail?: () => boolean } = {}): {
  clock: FakeClock;
  repo: ActivityLogRepository;
  sent: Sent[];
  pub: ActivityLogPublisher;
  add: (n: { type: string } & Record<string, unknown>) => void;
} {
  const clock = createFakeClock('2026-12-12T10:00:00Z');
  const db = openDatabase(':memory:');
  migrate(db, { clock });
  const repo = createNaploRepository(db, { clock });
  const sent: Sent[] = [];
  const pub = createNaploPublisher({
    repo,
    send: (channel, text) => {
      if (opts.fail?.() === true) return Promise.reject(new Error('discord down'));
      sent.push({ channel, text });
      return Promise.resolve();
    },
    clock,
    logger: createNullLogger(),
    timezone: 'Europe/Budapest',
    logChannelId: ACTIVITY_LOG,
    ...(opts.alerts === true ? { alertsChannelId: ALERTS } : {}),
    flushIntervalMs: 5 * MIN,
    maxChars: opts.maxChars ?? 1900,
  });
  const add = (n: { type: string } & Record<string, unknown>): void => {
    const e = activityLogEntryOf(n, {});
    repo.append(e);
    if (e.category === 'alert') pub.alertSoon();
  };
  return { clock, repo, sent, pub, add };
}

async function started(s: ReturnType<typeof setup>): Promise<void> {
  s.pub.start();
  await flushMicrotasks();
}

describe('activity log publisher', () => {
  it('batches by the interval: nothing before it, everything after, in order with local times', async () => {
    const s = setup();
    await started(s);
    s.add({ type: 'proactive_decision', decision: 'rejected', rule: 'conversation_active' });
    s.add({ type: 'reply_sent', runId: 'R1', lane: 'discord:dm:1', chars: 12 });
    await s.clock.advanceAsync(4 * MIN);
    expect(s.sent).toEqual([]);
    await s.clock.advanceAsync(1 * MIN);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]?.channel).toBe(ACTIVITY_LOG);
    const lines = s.sent[0]?.text.split('\n') ?? [];
    expect(lines[0]).toMatch(
      /^11:0\d 🧭 proactive decision · decision rejected · rule conversation_active$/,
    );
    expect(lines[1]).toContain('run R1');
  });

  it('every message stays under the limit; one long line is split', async () => {
    const s = setup({ maxChars: 200 });
    await started(s);
    for (let i = 0; i < 40; i++) s.add({ type: 'job_run', job: 'segments', closed: i });
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent.length).toBeGreaterThan(1);
    for (const m of s.sent) expect(m.text.length).toBeLessThanOrEqual(200);
    expect(
      s.sent
        .map((m) => m.text)
        .join('\n')
        .split('\n'),
    ).toHaveLength(40);
    const packed = packLines([{ id: 1, text: 'x'.repeat(450) }], 200);
    expect(packed.map((p) => [p.text.length, p.lastId])).toEqual([
      [200, undefined],
      [200, undefined],
      [50, 1],
    ]);
  });

  it('masks secrets and defuses mentions at the edge', async () => {
    const s = setup();
    await started(s);
    s.repo.append({
      category: 'alert',
      type: 'x',
      lane: null,
      runId: null,
      text: '@everyone key sk-or-v1-abcdefghijklmnopqrstuvwxyz0123',
      link: null,
    });
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent[0]?.text).not.toContain('abcdefghijklmnop');
    expect(s.sent[0]?.text).toContain('[REDACTED]');
    expect(s.sent[0]?.text).not.toContain('@everyone');
  });

  it('first start begins from now: old entries are not dumped', async () => {
    const s = setup();
    s.add({ type: 'job_run', job: 'prune', pruned: 3 });
    await started(s);
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent).toEqual([]);
  });

  it('a failed send keeps the entries; the next round delivers them once', async () => {
    let down = true;
    const s = setup({ fail: () => down });
    await started(s);
    s.add({ type: 'job_run', job: 'prune', pruned: 1 });
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent).toEqual([]);
    down = false;
    await s.clock.advanceAsync(5 * MIN);
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent).toHaveLength(1);
  });

  it('resumes from the stored cursor after a restart without resending', async () => {
    const s = setup();
    await started(s);
    s.add({ type: 'job_run', job: 'prune', pruned: 1 });
    await s.pub.stop();
    expect(s.sent).toHaveLength(1);
    s.add({ type: 'job_run', job: 'prune', pruned: 2 });
    const again = createNaploPublisher({
      repo: s.repo,
      send: (channel, text) => {
        s.sent.push({ channel, text });
        return Promise.resolve();
      },
      clock: s.clock,
      logger: createNullLogger(),
      timezone: 'Europe/Budapest',
      logChannelId: ACTIVITY_LOG,
      flushIntervalMs: 5 * MIN,
      maxChars: 1900,
    });
    again.start();
    await s.clock.advanceAsync(5 * MIN);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.text).toContain('pruned 2');
  });

  it('alerts reach the alerts channel within seconds; the activity log gets them in its batch too', async () => {
    const s = setup({ alerts: true });
    await started(s);
    s.add({
      type: 'fallback',
      role: 'chat',
      from: 'qwen/qwen3.8-27b',
      to: 'anthropic/claude-haiku-5.5',
    });
    s.add({ type: 'job_run', job: 'prune', pruned: 1 });
    await s.clock.advanceAsync(5_000);
    expect(s.sent.map((m) => m.channel)).toEqual([ALERTS]);
    expect(s.sent[0]?.text).toContain('fallback');
    expect(s.sent[0]?.text).not.toContain('prune');
    await s.clock.advanceAsync(5 * MIN);
    const activityLog = s.sent.filter((m) => m.channel === ACTIVITY_LOG);
    expect(activityLog).toHaveLength(1);
    expect(activityLog[0]?.text).toContain('fallback');
    expect(activityLog[0]?.text).toContain('prune');
    expect(s.sent.filter((m) => m.channel === ALERTS)).toHaveLength(1);
  });
});

describe('activity log coverage', () => {
  it('every proactive decision, fallback, budget event, held output, job run and user-tool change makes a line', () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ['proactive_decision', { decision: 'rejected' }, 'decision'],
      ['fallback', { from: 'a/b', to: 'c/d' }, 'alert'],
      ['budget_soft', { level: 'soft' }, 'alert'],
      ['budget_exceeded', { level: 'exceeded' }, 'alert'],
      ['budget_denied', { origin: 'slow_loop' }, 'alert'],
      ['reply_held', { reason: 'ngram' }, 'alert'],
      ['output_held', { reason: 'ngram' }, 'alert'],
      ['job_run', { job: 'segments', closed: 2 }, 'heartbeat'],
      ['user_tool_created', { tool: 'lyrics_lookup' }, 'user_tools'],
      ['user_tool_updated', { tool: 'lyrics_lookup' }, 'user_tools'],
      ['user_tool_removed', { tool: 'lyrics_lookup' }, 'user_tools'],
    ];
    for (const [type, fields, category] of cases) {
      const e = activityLogEntryOf({ type, ...fields }, {});
      expect(e.category, type).toBe(category);
      expect(e.text, type).toContain(type.replace(/_/g, ' '));
    }
  });

  it('private fixtures produce only codes, counts and ids', () => {
    const secretText = 'my favorite word is greenbanana42';
    const notices = [
      { type: 'promise_unrecorded', runId: 'R9', what: secretText },
      {
        type: 'reply_held',
        runId: 'R9',
        lane: 'discord:dm:1',
        text: secretText,
        reason: secretText,
      },
      { type: 'reminder_created', runId: 'R9', note: secretText, dueAt: '2026-12-12T22:30:00Z' },
      { type: 'forgotten', runId: 'R9', ids: ['m1'], kinds: ['person_fact'], content: secretText },
      { type: 'run_failed', runId: 'R9', error: `bad_request: ${secretText}` },
    ];
    for (const n of notices) {
      const e = activityLogEntryOf(n, { laneLabel: () => 'discord DM' });
      expect(e.text).not.toContain('greenbanana42');
      expect(e.text).toContain('run R9');
    }
  });

  it('per-reply lines carry the run id and no trace content', () => {
    const e = activityLogEntryOf(
      {
        type: 'reply_sent',
        runId: 'R1',
        lane: 'discord:dm:1',
        chars: 40,
        reply: 'hello greenbanana42',
        llm: [{ request: 'x' }],
        rationale: 'because',
      },
      {},
    );
    expect(e.text).toBe('📝 reply sent · discord:dm:1 · chars 40 · run R1');
  });
});

describe('activity log summaries', () => {
  it('tool lines carry names and counts only; the cost line is today by role, when changed', () => {
    const clock = createFakeClock('2026-12-12T10:00:00Z');
    let spend: { total: number; byRole: Record<string, number> } = {
      total: 0.42,
      byRole: { chat: 0.4, utility: 0.02 },
    };
    const sums = createNaploSummaries({
      clock,
      timezone: 'Europe/Budapest',
      toolCounts: () => [
        { tool: 'web_search', calls: 3, failed: 1 },
        { tool: 'remember', calls: 1, failed: 0 },
      ],
      spendSince: () => spend,
      costEveryMs: 60 * MIN,
    });
    expect(sums.collect().map((e) => [e.category, e.text])).toEqual([
      ['tools', '🔧 web_search ×3 (1 failed), remember'],
      ['cost', '💸 today $0.42 (chat 0.40 · utility 0.02)'],
    ]);
    clock.advance(10 * MIN);
    expect(sums.collect().map((e) => e.category)).toEqual(['tools']);
    clock.advance(60 * MIN);
    expect(sums.collect().map((e) => e.category)).toEqual(['tools']);
    spend = { total: 0.5, byRole: { chat: 0.5 } };
    expect(sums.collect().map((e) => e.category)).toEqual(['tools', 'cost']);
  });
});
