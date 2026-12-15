import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLaneNamer } from '@yuki/context';
import { createFakeClock, createNullLogger, unwrap } from '@yuki/kernel';
import { createTraceStore, migrate, openDatabase, privateTo, type RunTrace } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { formatTrace, resolveTraceRun } from '../src/index.js';

const laneName = createLaneNamer({
  channelNames: new Map([['300', 'general']]),
  personName: (id) => (id === 'discord:1' ? 'Morgan' : undefined),
});

function seed() {
  const clock = createFakeClock('2026-12-12T12:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  db.prepare(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s1', 'discord:dm:1', '2026-12-12', '2026-12-12T10:00:00Z')",
  ).run();
  const run = (id: string, lane: string, at: string) =>
    db
      .prepare(
        'INSERT INTO runs (id, kind, lane, started_at, taint_json) VALUES (?, \'chat\', ?, ?, \'{"kind":"public"}\')',
      )
      .run(id, lane, at);
  const msg = (
    id: string,
    role: string,
    ts: string,
    runId: string | null,
    platform: string | null,
  ) =>
    db
      .prepare(
        "INSERT INTO messages (id, session_id, ts, role, channel, text, visibility_json, run_id, platform_message_id) VALUES (?, 's1', ?, ?, 'discord:dm:1', 'x', '{\"kind\":\"public\"}', ?, ?)",
      )
      .run(id, ts, role, runId, platform);
  run('R1', 'discord:dm:1', '2026-12-12T10:00:01Z');
  run('R2', 'discord:ch:300', '2026-12-12T10:05:00Z');
  msg('M1', 'user', '2026-12-12T10:00:00Z', null, '800001');
  msg('M2', 'yuki', '2026-12-12T10:00:03Z', 'R1', '700001');
  return db;
}

describe('yukictl trace', () => {
  it('resolves run ids, message ids, Discord ids and --last [--lane]', () => {
    const db = seed();
    expect(resolveTraceRun(db, { id: 'R2' })).toBe('R2');
    expect(resolveTraceRun(db, { id: 'M2' })).toBe('R1');
    expect(resolveTraceRun(db, { id: '700001' })).toBe('R1'); // Yuki's Discord message
    expect(resolveTraceRun(db, { id: '800001' })).toBe('R1'); // the question: the run that answered it
    expect(resolveTraceRun(db, { last: true, laneName })).toBe('R2');
    expect(resolveTraceRun(db, { last: true, lane: 'DM with Morgan', laneName })).toBe('R1');
    expect(resolveTraceRun(db, { id: 'nope' })).toBeUndefined();
  });

  it('prints a trace layer by layer', () => {
    const clock = createFakeClock('2026-12-12T10:00:00Z');
    const store = createTraceStore({
      dir: join(mkdtempSync(join(tmpdir(), 'yuki-tr-')), 'traces'),
      retentionDays: 14,
      clock,
      logger: createNullLogger(),
    });
    const t: RunTrace = {
      schemaVersion: 1,
      runId: 'R1',
      createdAt: '2026-12-12T10:00:01Z',
      lane: 'discord:dm:1',
      kind: 'chat',
      purpose: 'reply',
      visibility: privateTo('discord:1'),
      outcome: 'replied',
      turn: {
        id: 'T1',
        kind: 'message',
        source: 'discord_dm',
        addressed: true,
        priority: 1,
        events: 2,
        waitedMs: 4100,
        reason: 'DM: always answered',
      },
      context: {
        totalTokens: 5200,
        overBudget: false,
        layers: [
          { layer: 'core', tokens: 3000, items: [] },
          {
            layer: 'recall',
            tokens: 400,
            items: [
              { id: 'm1', kind: 'note' },
              { id: 'm2', kind: 'segment' },
            ],
            dropped: 3,
          },
        ],
      },
      llm: [
        {
          purpose: 'reply',
          role: 'chat',
          request: [
            { role: 'system', content: [{ type: 'text', text: 'You are Yuki.' }] },
            { role: 'user', content: 'hi' },
          ],
          toolNames: ['web_fetch'],
          response: {
            model: 'fake/chat',
            fallback: false,
            content: '[mood: happy]\nhi!',
            toolCalls: [],
            inputTokens: 10,
            outputTokens: 3,
            cachedTokens: 0,
            costUsd: 0.0001,
            latencyMs: 800,
          },
        },
      ],
      tools: [
        {
          name: 'web_fetch',
          arguments: '{"url":"https://x"}',
          ok: false,
          result: '{"error":{"code":"dns_failed"}}',
          truncated: false,
        },
      ],
      rationale: { label: "the model's own explanation (not verified)", text: 'short and warm' },
      guard: { decision: 'not_public' },
      delivery: {
        status: 'delivered',
        text: 'hi!',
        platformMessageIds: ['700001'],
        at: '2026-12-12T10:00:03Z',
      },
    };
    store.write(t);
    const text = formatTrace(store.read('R1', { kind: 'operator' }) ?? t, {
      tz: 'Europe/Budapest',
      full: false,
      laneName,
    });
    for (const part of [
      'run R1  2026-12-12 11:00  discord DM with Morgan',
      'trace visibility: private to discord:1',
      '== Orchestrator\n  DM: always answered',
      '2 message(s) aggregated',
      '  recall      400 tok  1 note, 1 segment  (trimmed: 3)',
      '[system] You are Yuki.',
      'response from fake/chat',
      '[mood: happy]',
      'web_fetch (FAILED)',
      "== Rationale — the model's own explanation (not verified)",
      '== Output guard: not_public',
      '== Delivery: delivered at 11:00 · platform ids 700001',
    ])
      expect(text).toContain(part);
  });
});
