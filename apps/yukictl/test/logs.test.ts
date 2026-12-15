import { createLaneNamer } from '@yuki/context';
import { createFakeClock, unwrap } from '@yuki/kernel';
import { migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { formatRunLine, parseSince, readRunLog } from '../src/index.js';

const TZ = 'Europe/Budapest';

function seed() {
  const clock = createFakeClock('2026-12-12T12:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  db.prepare(
    "INSERT INTO persons (id, display_name, created_at, settings_json) VALUES ('discord:1', 'Morgan', '2026-12-12T00:00:00Z', '{}')",
  ).run();
  const run = (
    id: string,
    lane: string,
    start: string,
    end: string | null,
    outcome: string | null,
    error: string | null = null,
  ) =>
    db
      .prepare(
        'INSERT INTO runs (id, kind, lane, started_at, ended_at, taint_json, outcome, error) VALUES (?, \'chat\', ?, ?, ?, \'{"kind":"public"}\', ?, ?)',
      )
      .run(id, lane, start, end, outcome, error);
  const call = (
    run: string,
    role: string,
    model: string,
    outcome: string,
    usd: number,
    tsMs: number,
  ) =>
    db
      .prepare(
        'INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, outcome, ts, ts_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        `${run}-${String(tsMs)}`,
        run,
        role,
        model,
        'reply',
        usd,
        outcome,
        new Date(tsMs).toISOString(),
        tsMs,
      );
  const tool = (run: string, name: string, ok: 0 | 1, ts: string) =>
    db
      .prepare(
        "INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, ok, duration_ms, ts) VALUES (?, ?, ?, '{}', ?, 5, ?)",
      )
      .run(`${run}-${name}`, run, name, ok, ts);

  run('r1', 'discord:dm:1', '2026-12-12T10:25:00Z', '2026-12-12T10:25:04.200Z', 'replied');
  call('r1', 'chat', 'google/gemini-flash', 'error', 0, 1);
  call('r1', 'chat', 'openai/gpt-mini', 'ok', 0.0021, 2);
  call('r1', 'utility', 'cheap/checker', 'ok', 0, 3); // promise check: not shown as the model
  tool('r1', 'web_fetch', 0, '2026-12-12T10:25:01Z');
  tool('r1', 'remember', 1, '2026-12-12T10:25:02Z');
  run('r2', 'discord:ch:300', '2026-12-12T10:30:00Z', null, null);
  run(
    'r0',
    'discord:ch:300',
    '2026-12-11T20:00:00Z',
    '2026-12-11T20:00:01Z',
    'llm_error',
    'all_models_failed: boom',
  );
  const laneName = createLaneNamer({
    channelNames: new Map([['300', 'general']]),
    personName: (id) => (id === 'discord:1' ? 'Morgan' : undefined),
  });
  const opts = {
    since: '2026-12-11T23:00:00.000Z',
    limit: 200,
    laneName,
    primaryModel: (role: string) => (role === 'chat' ? 'google/gemini-flash' : undefined),
  };
  return { db, clock, opts };
}

describe('yukictl logs', () => {
  it('one compact line per run since the start of today, oldest first', () => {
    const s = seed();
    const lines = readRunLog(s.db, s.opts);
    expect(lines.map((l) => l.runId)).toEqual(['r1', 'r2']);
    expect(lines[0]).toMatchObject({
      laneName: 'discord DM with Morgan',
      outcome: 'replied',
      models: ['openai/gpt-mini'],
      fallback: true,
      tools: ['web_fetch!', 'remember'],
      latencyMs: 4200,
      costUsd: 0.0021,
    });
    expect(lines.map((l) => formatRunLine(l, TZ))).toEqual([
      '11:25:00  discord DM with Morgan      chat       replied     openai/gpt-mini (fallback)  [web_fetch! remember]  4.2s  $0.0021',
      '11:30:00  discord #general            chat       running     -  []  …  $0.0000',
    ]);
  });

  it('filters by lane name or id and honours the limit', () => {
    const s = seed();
    expect(readRunLog(s.db, { ...s.opts, lane: '#general' }).map((l) => l.runId)).toEqual(['r2']);
    expect(readRunLog(s.db, { ...s.opts, lane: 'discord:dm:1' }).map((l) => l.runId)).toEqual([
      'r1',
    ]);
    expect(readRunLog(s.db, { ...s.opts, limit: 1 }).map((l) => l.runId)).toEqual(['r2']);
  });

  it('shows the error of a failed run', () => {
    const s = seed();
    const all = readRunLog(s.db, { ...s.opts, since: '2026-12-11T00:00:00Z' });
    expect(all.map((l) => l.runId)).toEqual(['r0', 'r1', 'r2']);
    expect(formatRunLine(all[0]!, TZ)).toMatch(
      /21:00:00 .* llm_error .* ! all_models_failed: boom$/,
    );
  });

  it('parses --since', () => {
    const now = new Date('2026-12-12T12:00:00Z');
    expect(parseSince(undefined, now, TZ)).toEqual({ ok: true, value: '2026-12-11T23:00:00.000Z' });
    expect(parseSince('30m', now, TZ)).toEqual({ ok: true, value: '2026-12-12T11:30:00.000Z' });
    expect(parseSince('09:15', now, TZ)).toEqual({ ok: true, value: '2026-12-12T08:15:00.000Z' });
    expect(parseSince('2026-12-10T00:00:00Z', now, TZ)).toEqual({
      ok: true,
      value: '2026-12-10T00:00:00.000Z',
    });
    expect(parseSince('yesterday', now, TZ).ok).toBe(false);
  });
});
