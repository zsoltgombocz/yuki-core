import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createLaneNamer } from '@yuki/context';
import { createFakeClock, createIdGenerator, unwrap, type FakeClock } from '@yuki/kernel';
import {
  PUBLIC,
  createMindRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  type Db,
} from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMindExport,
  mindExportFileName,
  type MindExportDocument,
  type QueryContext,
} from '../src/index.js';
import { OWNER, REPO, contractValidator, startApi } from './helpers.js';

const TZ = 'Europe/Budapest';
// 2026-12-10 and 2026-12-11 in Budapest (UTC+1).
const SINCE = '2026-12-09T23:00:00.000Z';
const UNTIL = '2026-12-11T23:00:00.000Z';
const LIMITS = { maxDays: 31, maxBytes: 10_000_000 };

/**
 * A curiosity from before the range whose itch changes inside it, one created
 * and answered inside it by a research run (with model and tool calls) that
 * leaves a follow-up, which is then crowded out, a private one, thoughts and
 * thought ticks, and changes after the range that must not show.
 */
function scenario(): { db: Db; clock: FakeClock; ids: Record<'a' | 'b' | 'c' | 'p', string> } {
  const clock = createFakeClock('2026-12-08T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const pub = () => createTaint(PUBLIC);
  const curiosity = (title: string, score: number, runId?: string) => ({
    type: 'curiosity' as const,
    title,
    body: title,
    status: 'open',
    score,
    data: { question: title, noProgress: 0, researchRuns: 0 },
    origin: 'own_thought' as const,
    ...(runId !== undefined ? { runId } : {}),
  });
  const a = unwrap(mind.createNode(curiosity('Why is the sky blue?', 0.5), pub())).id;

  clock.set('2026-12-10T08:00:00.000Z');
  unwrap(mind.updateNode(a, { score: 0.7 }, PUBLIC, pub(), { reason: 'thought' }));
  clock.set('2026-12-10T09:00:00.000Z');
  const b = unwrap(mind.createNode(curiosity('How do tides work?', 0.6), pub())).id;

  // A research run on b.
  db.prepare(
    "INSERT INTO runs (id, kind, lane, started_at, ended_at, taint_json, outcome) VALUES ('RR1', 'heartbeat', 'internal:research', '2026-12-10T10:00:00.000Z', '2026-12-10T10:02:00.000Z', '{\"kind\":\"public\"}', 'replied')",
  ).run();
  const call = db.prepare(
    "INSERT INTO llm_calls (id, run_id, role, model, purpose, attempt, input_tokens, output_tokens, cost_usd, latency_ms, outcome, ts, ts_ms, inner_life) VALUES (?, ?, ?, 'fake/background', ?, 1, 100, 20, ?, 500, 'ok', ?, ?, 1)",
  );
  const at = (iso: string): [string, number] => [iso, Date.parse(iso)];
  call.run('C1', 'RR1', 'background', 'research', 0.01, ...at('2026-12-10T10:00:10.000Z'));
  call.run('C2', 'RR1', 'background', 'research', 0.02, ...at('2026-12-10T10:01:00.000Z'));
  const tool = db.prepare(
    "INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, ok, duration_ms, ts) VALUES (?, 'RR1', ?, '{}', ?, 100, ?)",
  );
  tool.run('T1', 'web_search', 1, '2026-12-10T10:00:20.000Z');
  tool.run('T2', 'web_fetch', 0, '2026-12-10T10:00:40.000Z');
  // Thought ticks (no run), one outside the range.
  call.run('K1', null, 'utility', 'mind_tick', 0.001, ...at('2026-12-10T11:00:00.000Z'));
  call.run('K2', null, 'utility', 'mind_tick', 0.002, ...at('2026-12-11T09:00:00.000Z'));
  call.run('K3', null, 'utility', 'mind_tick', 0.004, ...at('2026-12-12T09:00:00.000Z'));

  clock.set('2026-12-10T10:02:00.000Z');
  unwrap(
    mind.updateNode(
      b,
      {
        status: 'answered',
        score: 0.1,
        data: {
          question: 'How do tides work?',
          answer: 'the moon',
          researchRuns: 1,
          noProgress: 0,
        },
      },
      PUBLIC,
      pub(),
      { runId: 'RR1', event: 'research', reason: 'answered' },
    ),
  );
  const c = unwrap(
    mind.createNode(curiosity('Why does the moon pull water?', 0.6, 'RR1'), pub()),
  ).id;
  mind.link(c, b, 'spawned_from', pub(), 'RR1');

  clock.set('2026-12-10T11:00:00.000Z');
  unwrap(mind.addThought({ text: 'the sky again', mood: 'calm', nodeIds: [a] }, pub()));
  clock.set('2026-12-10T12:00:00.000Z');
  const p = unwrap(
    mind.createNode(
      { ...curiosity("Morgan's new song", 0.4), personId: OWNER, origin: 'conversation' },
      createTaint(privateTo(OWNER)),
    ),
  ).id;
  clock.set('2026-12-11T09:00:00.000Z');
  unwrap(mind.addThought({ text: 'tides, solved', nodeIds: [b] }, pub()));
  clock.set('2026-12-11T15:00:00.000Z');
  unwrap(mind.updateNode(a, { score: 0.65 }, PUBLIC, pub(), { reason: 'decay' }));
  clock.set('2026-12-11T16:00:00.000Z');
  unwrap(
    mind.updateNode(c, { status: 'dropped' }, PUBLIC, pub(), {
      event: 'status',
      reason: 'crowded_out',
    }),
  );
  // After the range.
  clock.set('2026-12-12T08:00:00.000Z');
  unwrap(mind.updateNode(a, { score: 0.9 }, PUBLIC, pub(), { reason: 'thought' }));
  unwrap(mind.addThought({ text: 'tomorrow', nodeIds: [a] }, pub()));
  clock.set('2026-12-12T12:00:00.000Z');
  return { db, clock, ids: { a, b, c, p } };
}

const queryOf = (db: Db): QueryContext => ({
  db,
  laneName: createLaneNamer({ channelNames: new Map(), personName: () => undefined }),
  primaryModel: () => undefined,
  hasTrace: () => false,
  timezone: TZ,
});

const build = (db: Db, now: Date, range = { from: '2026-12-10', to: '2026-12-11' }) =>
  buildMindExport({ query: queryOf(db), innerLifeCapUsd: 0.6 }, range, LIMITS, now);

const schema = (): object =>
  JSON.parse(
    readFileSync(join(REPO, 'docs', 'contracts', 'mind-export.schema.json'), 'utf8'),
  ) as object;

describe('mind export', () => {
  it('rebuilds the range: graphs at start and end, histories, itch over time, runs, ticks and counts', () => {
    const { db, clock, ids } = scenario();
    const doc = JSON.parse(unwrap(build(db, clock.now()))) as MindExportDocument;
    const ajv = contractValidator();
    expect(ajv.validate(schema(), doc), ajv.errorsText()).toBe(true);
    expect(doc).toMatchObject({
      exportVersion: 1,
      timezone: TZ,
      from: '2026-12-10',
      to: '2026-12-11',
      generatedAt: '2026-12-12T12:00:00.000Z',
    });

    // Before the range only the old curiosity existed, with its old itch.
    expect(doc.graphAtStart.at).toBe(SINCE);
    expect(doc.graphAtStart.nodes.map((n) => [n.id, n.score])).toEqual([[ids.a, 0.5]]);
    // At the end of the range: the itch of then, not the later change.
    expect(doc.graphAtEnd.at).toBe(UNTIL);
    const end = new Map(doc.graphAtEnd.nodes.map((n) => [n.id, n]));
    expect(end.get(ids.a)?.score).toBe(0.65);
    expect(end.get(ids.b)?.status).toBe('answered');
    expect(end.get(ids.c)?.status).toBe('dropped');
    expect(end.get(ids.p)?.visibility).toEqual({ kind: 'private', audience: [OWNER] });
    expect(doc.graphAtEnd.edges.map((e) => e.kind)).toEqual(['spawned_from']);

    const node = new Map(doc.nodes.map((n) => [n.id, n]));
    expect(doc.nodes.map((n) => n.id)).toEqual([ids.a, ids.b, ids.c, ids.p]);
    const a = node.get(ids.a);
    expect(a?.createdInRange).toBe(false);
    expect(a?.score).toBe(0.9); // the record as it is now
    // Its itch at the end and at the start of the range, as top-level fields.
    expect(a?.itch).toBe(0.65);
    expect(a?.itchAtStart).toBe(0.5);
    expect(a?.scoreSeries).toEqual([
      { ts: SINCE, score: 0.5 },
      { ts: '2026-12-10T08:00:00.000Z', score: 0.7 },
      { ts: '2026-12-11T15:00:00.000Z', score: 0.65 },
      { ts: UNTIL, score: 0.65 },
    ]);
    expect(a?.history.map((h) => [h.type, h.reason])).toEqual([
      ['score', 'thought'],
      ['thought', null],
      ['score', 'decay'],
    ]);
    expect(a?.history[0]?.data).toMatchObject({ score: 0.7, prev: { score: 0.5 } });
    const b = node.get(ids.b);
    expect(b?.createdInRange).toBe(true);
    expect(b?.itchAtStart).toBeNull();
    expect(b?.scoreSeries).toEqual([
      { ts: '2026-12-10T09:00:00.000Z', score: 0.6 },
      { ts: '2026-12-10T10:02:00.000Z', score: 0.1 },
      { ts: UNTIL, score: 0.1 },
    ]);
    expect(b?.history.find((h) => h.type === 'research')).toMatchObject({
      runId: 'RR1',
      reason: 'answered',
      data: { status: 'answered', prev: { status: 'open' } },
    });
    expect(node.get(ids.p)?.visibility).toEqual({ kind: 'private', audience: [OWNER] });

    expect(doc.edges.map((e) => [e.from, e.to, e.kind])).toEqual([[ids.c, ids.b, 'spawned_from']]);
    expect(doc.events).toHaveLength(10);
    const times = doc.events.map((e) => `${e.ts}:${String(e.id).padStart(8, '0')}`);
    expect(times).toEqual([...times].sort());
    expect(doc.thoughts.map((t) => [t.text, t.mood, t.nodeIds])).toEqual([
      ['the sky again', 'calm', [ids.a]],
      ['tides, solved', null, [ids.b]],
    ]);

    expect(doc.runs).toEqual([
      {
        runId: 'RR1',
        startedAt: '2026-12-10T10:00:00.000Z',
        endedAt: '2026-12-10T10:02:00.000Z',
        kind: 'heartbeat',
        purpose: 'research',
        outcome: 'replied',
        curiosity: { id: ids.b, title: 'How do tides work?' },
        nodeIds: [ids.b, ids.c].sort(),
        research: { nodeId: ids.b, outcome: 'answered', reason: 'answered' },
        tools: [
          { name: 'web_search', ok: true },
          { name: 'web_fetch', ok: false },
        ],
        models: ['fake/background'],
        inputTokens: 200,
        outputTokens: 40,
        cachedTokens: 0,
        costUsd: 0.03,
        error: null,
        visibility: { kind: 'public' },
      },
    ]);

    expect(doc.ticks).toEqual([
      {
        day: '2026-12-10',
        ticks: 1,
        tickCostUsd: 0.001,
        thoughts: 1,
        innerLifeCalls: 3,
        innerLifeCostUsd: 0.031,
        innerLifeCapUsd: 0.6,
      },
      {
        day: '2026-12-11',
        ticks: 1,
        tickCostUsd: 0.002,
        thoughts: 1,
        innerLifeCalls: 1,
        innerLifeCostUsd: 0.002,
        innerLifeCapUsd: 0.6,
      },
    ]);
    expect(doc.stats).toEqual({
      atEnd: { curiosity: { answered: 1, dropped: 1, open: 2 } },
      nodesCreated: 3,
      answered: 1,
      dropped: { bored: 0, crowdedOut: 1, other: 0 },
      research: { answered: 1, progress: 0, noProgress: 0, failed: 0 },
      followUpsCreated: 1,
      thoughts: 2,
      ticks: 2,
      costUsd: { runs: 0.03, ticks: 0.003, total: 0.033 },
    });
  });

  it('is deterministic apart from generatedAt; a range reaching today ends now', () => {
    const { db, clock } = scenario();
    const one = JSON.parse(unwrap(build(db, clock.now()))) as Record<string, unknown>;
    const two = JSON.parse(unwrap(build(db, new Date('2026-12-12T13:00:00.000Z')))) as Record<
      string,
      unknown
    >;
    expect(one.generatedAt).not.toEqual(two.generatedAt);
    expect({ ...one, generatedAt: null }).toEqual({ ...two, generatedAt: null });

    const today = JSON.parse(
      unwrap(build(db, clock.now(), { from: '2026-12-11', to: '2026-12-12' })),
    ) as MindExportDocument;
    expect(today.graphAtEnd.at).toBe('2026-12-12T12:00:00.000Z');
    expect(today.ticks.map((t) => t.day)).toEqual(['2026-12-11', '2026-12-12']);
    expect(today.thoughts.map((t) => t.text)).toEqual(['tides, solved', 'tomorrow']);
  });

  it('refuses bad ranges and documents over the size limit', () => {
    const { db, clock } = scenario();
    const q = { query: queryOf(db) };
    const refuse = (from: string, to: string, limits = LIMITS) => {
      const r = buildMindExport(q, { from, to }, limits, clock.now());
      return r.ok ? undefined : r.error;
    };
    expect(refuse('2026-02-30', '2026-03-01')?.code).toBe('bad_range');
    expect(refuse('2026-12-11', '2026-12-10')?.message).toContain('to is before from');
    expect(refuse('2026-12-01', '2026-12-11', { maxDays: 7, maxBytes: 1e7 })?.message).toContain(
      'at most 7',
    );
    expect(refuse('2026-12-10', '2026-12-11', { maxDays: 7, maxBytes: 300 })?.code).toBe(
      'too_large',
    );
    expect(mindExportFileName({ from: '2026-12-10', to: '2026-12-11' })).toBe(
      'yuki-mind-2026-12-10_2026-12-11.json.gz',
    );
  });
});

describe('GET /api/v1/mind/export', () => {
  type Api = Awaited<ReturnType<typeof startApi>>;
  let running: Api[] = [];
  afterEach(async () => {
    for (const s of running) await s.api.stop();
    running = [];
  });
  const start = async (...a: Parameters<typeof startApi>): Promise<Api> => {
    const s = await startApi(...a);
    running.push(s);
    return s;
  };

  it('is a gzip JSON download valid against mind-export.schema.json, private content included', async () => {
    const s = await start({ rate_limit_per_minute: 1000 }, { innerLifeCapUsd: 0.6 });
    const res = await s.get('/api/v1/mind/export?from=2026-12-12');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/gzip');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="yuki-mind-2026-12-12_2026-12-12.json.gz"',
    );
    const doc = JSON.parse(
      gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8'),
    ) as MindExportDocument;
    const ajv = contractValidator();
    expect(ajv.validate(schema(), doc), ajv.errorsText()).toBe(true);
    expect(doc.nodes.map((n) => n.id)).toEqual(['N1', 'N2']);
    expect(doc.nodes.find((n) => n.id === 'N2')?.visibility).toEqual({
      kind: 'private',
      audience: [OWNER],
    });
    expect(doc.ticks).toMatchObject([{ day: '2026-12-12', innerLifeCapUsd: 0.6 }]);
    expect(doc.graphAtEnd.at).toBe('2026-12-12T12:00:00.000Z');
  });

  it('refuses bad ranges (400) and documents over export_max_bytes (413)', async () => {
    const s = await start({ rate_limit_per_minute: 1000, export_max_days: 7 });
    for (const q of [
      '',
      '?from=2026-02-30',
      '?from=12-12-2026',
      '?from=2026-12-12&to=2026-12-11',
      '?from=2026-12-01&to=2026-12-12',
      '?from=2026-12-12&traces=true',
    ])
      expect((await s.get(`/api/v1/mind/export${q}`)).status, q).toBe(400);
    const small = await start({ rate_limit_per_minute: 1000, export_max_bytes: 500 });
    const r = await small.get('/api/v1/mind/export?from=2026-12-12');
    expect(r.status).toBe(413);
    expect(((await r.json()) as { error: { message: string } }).error.message).toContain(
      'shorten the range',
    );
  });
});
