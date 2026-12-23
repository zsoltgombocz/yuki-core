import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLaneNamer } from '@yuki/context';
import { createFakeClock, createIdGenerator, unwrap, type FakeClock } from '@yuki/kernel';
import {
  PUBLIC,
  createInfluenceLabelStore,
  createMemoryRepository,
  createMindRepository,
  createMindVectorStore,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  type Db,
} from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analysisWarnings,
  buildAnalysis,
  type Analysis,
  type AnalysisDay,
  type AnalysisSettings,
  type QueryContext,
} from '../src/index.js';
import { OWNER, REPO, contractValidator, startApi } from './helpers.js';

const TZ = 'Europe/Budapest';
const SETTINGS: AnalysisSettings = {
  innerLifeCapUsd: 0.5,
  maxTopicShare: 0.4,
  selfShare: 0.2,
  itchThreshold: 0.6,
  webSlotsPerDay: 10,
  thoughtsKeepDays: 90,
};
const RANGE = { from: '2026-12-10', to: '2026-12-12' };

/**
 * Three local days (Budapest, UTC+1): a first day of thoughts that mostly face
 * inward and repeat each other, spend over the inner-life cap, an under-used
 * web slot and one that broke off; a silent second day with an interrupted run
 * and a closed promise; a third day with a private thought, a discovery run
 * and a dropped promise. Research keeps going back to one topic; a curiosity
 * is answered, one dropped from boredom, one gets a question merged in.
 * Promise heartbeats take more than a third of the heartbeats.
 */
function scenario(
  extra?: (h: {
    mind: ReturnType<typeof createMindRepository>;
    clock: FakeClock;
    a: string;
    b: string;
  }) => void,
): { db: Db; clock: FakeClock; ids: Record<'a' | 'b' | 'c' | 'd', string> } {
  const clock = createFakeClock('2026-12-08T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const mind = createMindRepository(db, { clock, ids });
  const memories = createMemoryRepository(db, { clock, ids });
  const pub = () => createTaint(PUBLIC);
  const curiosity = (title: string, score: number, data: Record<string, unknown> = {}) => ({
    type: 'curiosity' as const,
    title,
    body: title,
    status: 'open',
    score,
    data: { question: title, noProgress: 0, researchRuns: 0, ...data },
    origin: 'own_thought' as const,
  });
  const research = (id: string, runId: string, patch: Record<string, unknown> = {}) =>
    unwrap(
      mind.updateNode(id, patch, PUBLIC, pub(), { runId, event: 'research', reason: 'progress' }),
    );
  const at = (iso: string): [string, number] => [iso, Date.parse(iso)];

  // Before the range: one itchy curiosity and two promises.
  const a = unwrap(mind.createNode(curiosity('How do volcanoes form?', 0.7), pub())).id;
  const p1 = unwrap(memories.write({ kind: 'promise', content: 'send Morgan the map' }, pub())).id;
  const p4 = unwrap(
    memories.write({ kind: 'promise', content: 'read the article Taylor sent' }, pub()),
  ).id;

  // Day 1, 2026-12-10.
  clock.set('2026-12-10T07:00:00.000Z');
  const b = unwrap(
    mind.createNode(
      curiosity('Why does Iceland have so many volcanoes?', 0.65, { topic: a }),
      pub(),
    ),
  ).id;
  const c = unwrap(mind.createNode(curiosity('What makes me curious at all?', 0.5), pub())).id;
  const d = unwrap(mind.createNode(curiosity('How are glaciers measured?', 0.4), pub())).id;
  mind.link(d, a, 'related_to', pub());
  const p2 = unwrap(
    memories.write({ kind: 'promise', content: 'ask Taylor about the trip' }, pub()),
  ).id;
  db.prepare(
    'INSERT INTO promise_states (memory_id, waiting_on_other, progress_at) VALUES (?, 1, ?)',
  ).run(p2, '2026-12-10T07:00:00.000Z');
  const p3 = unwrap(memories.write({ kind: 'promise', content: 'find a poem' }, pub())).id;

  clock.set('2026-12-10T08:00:00.000Z');
  research(a, 'RR1', { score: 0.71 });
  clock.set('2026-12-10T09:00:00.000Z');
  research(a, 'RR2', { score: 0.72 });
  clock.set('2026-12-10T10:00:00.000Z');
  research(b, 'RR3', { status: 'answered' });
  clock.set('2026-12-10T11:00:00.000Z');
  research(c, 'RR4', { score: 0.52 });
  unwrap(
    mind.updateNode(c, { score: 0.55 }, PUBLIC, pub(), {
      event: 'merged',
      reason: 'a new question about herself merged in: why do I wonder?',
    }),
  );
  clock.set('2026-12-10T12:00:00.000Z');
  unwrap(
    mind.updateNode(d, { status: 'dropped' }, PUBLIC, pub(), {
      event: 'status',
      reason: 'bored: no progress three times',
    }),
  );

  const thoughts: [string, string, 'inward' | 'outward' | undefined][] = [
    ['2026-12-10T13:00:00.000Z', 'tide pools harbour creatures waiting', 'outward'],
    ['2026-12-10T13:30:00.000Z', 'tide pools harbour creatures again', 'inward'],
    ['2026-12-10T14:00:00.000Z', 'tide pools harbour creatures forever', 'inward'],
    ['2026-12-10T14:30:00.000Z', 'tide pools harbour creatures tonight', 'inward'],
    ['2026-12-10T15:00:00.000Z', 'Why do I feel so restless about myself', undefined],
  ];
  for (const [ts, text, facing] of thoughts) {
    clock.set(ts);
    unwrap(mind.addThought({ text, nodeIds: [], ...(facing ? { facing } : {}) }, pub()));
  }

  const call = db.prepare(
    "INSERT INTO llm_calls (id, run_id, role, model, purpose, attempt, cost_usd, outcome, ts, ts_ms, inner_life) VALUES (?, NULL, 'utility', 'fake/utility', ?, ?, ?, 'ok', ?, ?, ?)",
  );
  call.run('K1', 'mind_tick', 1, 0.2, ...at('2026-12-10T13:00:00.000Z'), 1);
  call.run('K2', 'mind_tick', 2, 0.2, ...at('2026-12-10T13:00:05.000Z'), 1);
  call.run('K3', 'mind_tick', 1, 0.2, ...at('2026-12-10T14:00:00.000Z'), 1);
  call.run('C1', 'reply', 1, 0.1, ...at('2026-12-12T10:00:00.000Z'), 0);
  // Outside the range.
  call.run('K4', 'mind_tick', 1, 0.9, ...at('2026-12-13T09:00:00.000Z'), 1);

  // Day 2, 2026-12-11: no thought; a run left interrupted; a promise closed.
  db.prepare(
    "INSERT INTO runs (id, kind, lane, started_at, ended_at, taint_json, outcome) VALUES ('RI', 'heartbeat', 'internal:heartbeat', '2026-12-11T10:00:00.000Z', '2026-12-11T10:05:00.000Z', '{\"kind\":\"public\"}', 'interrupted')",
  ).run();
  clock.set('2026-12-11T12:00:00.000Z');
  unwrap(memories.update(p1, { status: 'done' }, PUBLIC, pub()));

  // Day 3, 2026-12-12: a private thought, a discovery run, a promise dropped.
  clock.set('2026-12-12T09:00:00.000Z');
  unwrap(
    mind.addThought(
      { text: "Morgan's guitar song", nodeIds: [], facing: 'outward' },
      createTaint(privateTo(OWNER)),
    ),
  );
  clock.set('2026-12-12T10:00:00.000Z');
  unwrap(
    mind.addThought(
      { text: 'Volcanoes in Iceland erupt again', nodeIds: [], facing: 'outward' },
      pub(),
    ),
  );
  db.prepare(
    "INSERT INTO runs (id, kind, lane, started_at, ended_at, taint_json, outcome) VALUES ('RD', 'heartbeat', 'internal:discovery', '2026-12-12T11:00:00.000Z', '2026-12-12T11:05:00.000Z', '{\"kind\":\"public\"}', 'replied')",
  ).run();
  clock.set('2026-12-12T12:00:00.000Z');
  unwrap(memories.update(p3, { status: 'archived' }, PUBLIC, pub()));
  extra?.({ mind, clock, a, b });

  // After the range: a promise kept (still open at the end of the range).
  clock.set('2026-12-13T10:00:00.000Z');
  unwrap(memories.update(p4, { status: 'done' }, PUBLIC, pub()));

  // The bounded logs in the job states.
  const save = db.prepare('INSERT INTO jobs (name, state_json) VALUES (?, ?)');
  const slot = (id: string, atIso: string, day: string, status: string, kind = 'discovery') => ({
    id,
    at: atIso,
    hour: `${day}T${atIso.slice(11, 13)}`,
    day,
    by: 'heartbeat',
    kind,
    status,
  });
  save.run(
    'web_slot',
    JSON.stringify({
      entries: [
        slot('s0', '2026-12-09T09:00:00.000Z', '2026-12-09', 'done'),
        slot('s1', '2026-12-10T09:00:00.000Z', '2026-12-10', 'done'),
        slot('s2', '2026-12-10T10:00:00.000Z', '2026-12-10', 'interrupted', 'research'),
      ],
      queued: null,
    }),
  );
  const beat = (atIso: string, group: string) => ({ at: atIso, kind: group, group });
  save.run(
    'heartbeat',
    JSON.stringify({
      kinds_log: [
        beat('2026-12-09T20:00:00.000Z', 'rest'),
        beat('2026-12-10T08:00:00.000Z', 'promise'),
        beat('2026-12-10T09:00:00.000Z', 'promise'),
        beat('2026-12-10T10:00:00.000Z', 'promise'),
        beat('2026-12-10T11:00:00.000Z', 'roam'),
        beat('2026-12-10T12:00:00.000Z', 'roam'),
        beat('2026-12-10T13:00:00.000Z', 'roam'),
        beat('2026-12-11T08:00:00.000Z', 'rest'),
      ],
    }),
  );
  clock.set('2026-12-13T12:00:00.000Z');
  return { db, clock, ids: { a, b, c, d } };
}

/** The Iceland curiosity of the scenario. */
const ids0 = (db: Db): string =>
  db
    .prepare<[], { id: string }>(
      "SELECT id FROM mind_nodes WHERE title = 'Why does Iceland have so many volcanoes?'",
    )
    .get()?.id ?? '';

const queryOf = (db: Db): QueryContext => ({
  db,
  laneName: createLaneNamer({ channelNames: new Map(), personName: () => undefined }),
  primaryModel: () => undefined,
  hasTrace: () => false,
  timezone: TZ,
});

const schema = (): object =>
  JSON.parse(
    readFileSync(join(REPO, 'docs', 'contracts', 'analysis.schema.json'), 'utf8'),
  ) as object;

describe('analysis: where her mind went and what reached replies', () => {
  it('context inclusion, notes opened, lifecycle, topics, opinions and health from stored data', () => {
    let op = '';
    const { db, clock, ids } = scenario(({ mind, clock: c, a: na, b: nb }) => {
      const pub = () => createTaint(PUBLIC);
      // A stored opinion formed on day 3.
      c.set('2026-12-12T12:30:00.000Z');
      op = unwrap(
        mind.createNode(
          {
            type: 'opinion',
            title: 'Volcanoes are patient',
            body: 'Volcanoes are patient',
            status: 'active',
            score: 0.6,
            data: {
              statements: [
                {
                  at: '2026-12-12T12:30:00.000Z',
                  statement: 'Volcanoes are patient',
                  confidence: 0.6,
                  reason: 'read about Iceland',
                  runId: 'RR9',
                },
              ],
            },
            origin: 'reading',
            runId: 'RR9',
            timeline: 'new opinion: Volcanoes are patient',
          },
          pub(),
        ),
      ).id;
      // A thought on day 3 naming two nodes of one topic.
      c.set('2026-12-12T12:40:00.000Z');
      unwrap(
        mind.addThought({ text: 'Iceland again', nodeIds: [na, nb], facing: 'outward' }, pub()),
      );
    });
    // Replies: one recorded before node ids were kept, two with them.
    const exp = db.prepare(
      'INSERT INTO mind_exposure (run_id, ts, lane, visibility_json, thought_id, node_ids_json) VALUES (?, ?, ?, ?, ?, ?)',
    );
    exp.run('X0', '2026-12-10T10:00:00.000Z', 'discord:ch:1', '{"kind":"public"}', null, null);
    exp.run(
      'X1',
      '2026-12-12T10:00:00.000Z',
      'discord:ch:1',
      '{"kind":"public"}',
      'T1',
      JSON.stringify([ids.b, ids.a]),
    );
    exp.run(
      'X2',
      '2026-12-12T11:00:00.000Z',
      'discord:ch:1',
      '{"kind":"public"}',
      null,
      JSON.stringify([ids.b]),
    );
    // A chat run that opened a note, a background run that failed, a dropped job.
    db.prepare(
      "INSERT INTO runs (id, kind, lane, started_at, ended_at, taint_json, outcome) VALUES ('CR', 'chat', 'discord:ch:1', '2026-12-12T10:00:00.000Z', '2026-12-12T10:00:05.000Z', '{\"kind\":\"public\"}', 'replied'), ('BF', 'slow', 'internal:habit', '2026-12-11T09:00:00.000Z', '2026-12-11T09:01:00.000Z', '{\"kind\":\"public\"}', 'llm_error')",
    ).run();
    db.prepare(
      "INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, result_summary, ok, duration_ms, ts) VALUES ('TN', 'CR', 'notes_read', '{\"path\":\"volcanoes.md\"}', 'ok', 1, 5, '2026-12-12T10:00:02.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO activity_log_entries (ts, ts_ms, category, type, text) VALUES ('2026-12-11T15:00:00.000Z', ?, 'decision', 'job_dropped', 'dropped')",
    ).run(Date.parse('2026-12-11T15:00:00.000Z'));

    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, clock.now()));
    const ajv = contractValidator();
    expect(ajv.validate(schema(), a), ajv.errorsText()).toBe(true);

    expect(a.influence.thoughtMeasuredSince).toBe('2026-12-12T10:00:00.000Z');
    expect(a.influence.nodesMeasuredSince).toBe('2026-12-12T10:00:00.000Z');
    expect(a.influence.notesOpened).toEqual({
      chatRuns: 1,
      runs: 1,
      items: [
        {
          runId: 'CR',
          ts: '2026-12-12T10:00:02.000Z',
          lane: expect.any(String),
          note: 'volcanoes.md',
          visibility: PUBLIC,
        },
      ],
    });
    expect(a.influence.contextNodes).toMatchObject({
      replies: 2,
      withNodes: 2,
      top: [
        { nodeId: ids.b, replies: 2, type: 'curiosity' },
        { nodeId: ids.a, replies: 1, title: 'How do volcanoes form?' },
      ],
    });

    const [l1, l2, l3] = a.lifecycle.days;
    expect(l1).toMatchObject({
      created: 3,
      answered: 1,
      merged: 1,
      dropped: { bored: 1, crowdedOut: 0, other: 0 },
      openAtEnd: 2,
    });
    expect(l2).toMatchObject({ created: 0, answered: 0, openAtEnd: 2 });
    expect(l3?.openAtEnd).toBe(2);
    expect(a.lifecycle.openAge).toEqual({ under1d: 0, d1to3: 1, d3to7: 1, over7d: 0 });
    expect(a.lifecycle.openNeverResearched).toBe(0);
    expect(a.lifecycle.researchOutcomes).toEqual([{ outcome: 'progress', runs: 4 }]);

    expect(a.thoughtDays.map((d) => [d.day, d.nodes, d.topics])).toEqual([
      ['2026-12-10', 0, 0],
      ['2026-12-11', 0, 0],
      ['2026-12-12', 2, 1],
    ]);
    expect(a.topicDays[0]).toMatchObject({
      researchRuns: 4,
      selfRuns: 1,
      top: { topic: ids.a, title: 'How do volcanoes form?', runs: 3, share: 0.75 },
    });
    expect(a.topicDays[1]?.top).toBeNull();

    expect(a.opinions).toEqual([
      {
        nodeId: op,
        statement: 'Volcanoes are patient',
        status: 'active',
        confidence: 0.6,
        createdAt: '2026-12-12T12:30:00.000Z',
        changedInRange: true,
        visibility: PUBLIC,
        history: [
          {
            at: '2026-12-12T12:30:00.000Z',
            statement: 'Volcanoes are patient',
            confidence: 0.6,
            reason: 'read about Iceland',
            runId: 'RR9',
          },
        ],
        majorChanges: [
          {
            ts: '2026-12-12T12:30:00.000Z',
            text: 'new opinion: Volcanoes are patient',
            runId: 'RR9',
          },
        ],
      },
    ]);

    expect(a.health.days).toEqual([
      { day: '2026-12-10', failedRuns: 0, interruptedRuns: 0, droppedJobs: 0 },
      { day: '2026-12-11', failedRuns: 1, interruptedRuns: 1, droppedJobs: 1 },
      { day: '2026-12-12', failedRuns: 0, interruptedRuns: 0, droppedJobs: 0 },
    ]);
  });

  it('candidates by kind, thought development, labels, band reliability and the measuring cost', () => {
    let iceland = '';
    let op = '';
    const { db, clock } = scenario(({ mind, clock: c, a: na, b: nb }) => {
      const pub = () => createTaint(PUBLIC);
      c.set('2026-12-12T12:30:00.000Z');
      op = unwrap(
        mind.createNode(
          {
            type: 'opinion',
            title: 'Volcanoes are patient',
            body: 'Volcanoes are patient',
            status: 'active',
            score: 0.6,
            data: {
              statements: [
                {
                  at: '2026-12-12T12:30:00.000Z',
                  statement: 'Volcanoes are patient',
                  confidence: 0.6,
                },
              ],
            },
            origin: 'reading',
          },
          pub(),
        ),
      ).id;
      c.set('2026-12-12T12:40:00.000Z');
      iceland = unwrap(
        mind.addThought({ text: 'Iceland again', nodeIds: [na, nb], facing: 'outward' }, pub()),
      ).id;
    });
    const earlier =
      db
        .prepare<[], { id: string }>(
          "SELECT id FROM thoughts WHERE text = 'Volcanoes in Iceland erupt again'",
        )
        .get()?.id ?? '';
    const vectors = createMindVectorStore(db, { clock });
    vectors.put('thought', earlier, 'm', new Float32Array([1, 0, 0]), 'h');
    vectors.put('thought', iceland, 'm', new Float32Array([0.8, 0.6, 0]), 'h');
    const sid = `${op}@2026-12-12T12:30:00.000Z`;
    vectors.put('opinion', sid, 'm', new Float32Array([0, 0, 1]), 'h');
    const exp = db.prepare(
      'INSERT INTO mind_exposure (run_id, ts, lane, visibility_json, thought_id, thought_similarity, finding_id, finding_similarity, node_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    exp.run(
      'X1',
      '2026-12-12T10:00:00.000Z',
      'discord:ch:1',
      '{"kind":"public"}',
      iceland,
      0.45,
      null,
      null,
      '[]',
    );
    exp.run(
      'X2',
      '2026-12-12T11:00:00.000Z',
      'discord:ch:1',
      '{"kind":"public"}',
      null,
      null,
      ids0(db),
      0.25,
      '[]',
    );
    exp.run(
      'X3',
      '2026-12-12T13:00:00.000Z',
      'discord:ch:1',
      '{"kind":"public"}',
      null,
      null,
      null,
      null,
      '[]',
    );
    // A reply before the opinion existed is never paired with it.
    vectors.put('reply', 'X1', 'm', new Float32Array([0, 0, 1]), 'h');
    vectors.put('reply', 'X3', 'm', new Float32Array([0, 0.6, 0.8]), 'h');
    const labels = createInfluenceLabelStore(db, { clock });
    labels.set({ kind: 'thought', runId: 'X1', itemId: iceland, label: 'uses', similarity: 0.45 });
    labels.set({ kind: 'finding', runId: 'X2', itemId: ids0(db), label: 'no', similarity: 0.25 });
    labels.set({ kind: 'opinion', runId: 'X3', itemId: sid, label: 'unsure', similarity: 0.8 });
    db.prepare(
      "INSERT INTO llm_calls (id, run_id, role, model, purpose, attempt, cost_usd, outcome, ts, ts_ms, inner_life) VALUES ('V1', NULL, 'embeddings', 'm', 'mind_vectors', 1, 0.0002, 'ok', '2026-12-12T12:45:00.000Z', ?, 0), ('V2', NULL, 'embeddings', 'm', 'mind_impact', 1, 0.0001, 'ok', '2026-12-12T13:00:00.000Z', ?, 0)",
    ).run(Date.parse('2026-12-12T12:45:00.000Z'), Date.parse('2026-12-12T13:00:00.000Z'));

    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, clock.now()));
    expect(contractValidator().validate(schema(), a)).toBe(true);
    const inf = a.influence;
    expect(inf.vectorsSince).not.toBeNull();
    expect(inf.candidates.thought).toEqual([
      expect.objectContaining({
        runId: 'X1',
        itemId: iceland,
        excerpt: 'Iceland again',
        similarity: 0.45,
        label: 'uses',
        nodeId: null,
      }),
    ]);
    expect(inf.candidates.finding).toEqual([
      expect.objectContaining({ runId: 'X2', similarity: 0.25, label: 'no' }),
    ]);
    expect(inf.candidates.opinion).toEqual([
      expect.objectContaining({
        runId: 'X3',
        itemId: sid,
        nodeId: op,
        excerpt: 'Volcanoes are patient',
        similarity: 0.8,
        label: 'unsure',
      }),
    ]);
    expect(inf.labels).toEqual({
      finding: { uses: 0, no: 1, unsure: 0 },
      thought: { uses: 1, no: 0, unsure: 0 },
      opinion: { uses: 0, no: 0, unsure: 1 },
    });
    const band = (kind: string, b: string) =>
      inf.reliability.find((r) => r.kind === kind && r.band === b);
    expect(band('thought', 'under50')).toEqual({
      kind: 'thought',
      band: 'under50',
      uses: 1,
      no: 0,
      unsure: 0,
      precision: 1,
    });
    expect(band('finding', 'under30')).toMatchObject({ no: 1, precision: 0 });
    expect(band('opinion', 'atLeast50')).toMatchObject({ unsure: 1, precision: null });
    expect(inf.vectorCost[2]).toEqual({
      day: '2026-12-12',
      mindVectorsUsd: 0.0002,
      mindImpactUsd: 0.0001,
      calls: 2,
    });
    // Both thoughts of day 3 have vectors; only the later one builds on an earlier thought.
    expect(a.development).toEqual({
      measured: 2,
      items: [
        expect.objectContaining({
          thoughtId: iceland,
          earlierId: earlier,
          similarity: 0.8,
          sharedNodes: 0,
        }),
      ],
    });
  });

  it('says "not measured" rather than zero before the data exists', () => {
    const { db, clock } = scenario();
    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, clock.now()));
    expect(a.influence.thoughtMeasuredSince).toBeNull();
    expect(a.influence.nodesMeasuredSince).toBeNull();
    expect(a.influence.contextNodes).toBeNull();
    expect(a.opinions).toEqual([]);
  });
});

describe('analysis', () => {
  it('counts the days, topics, repetition, curiosities and promises, valid against analysis.schema.json', () => {
    const { db, clock, ids } = scenario();
    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, clock.now()));
    const ajv = contractValidator();
    expect(ajv.validate(schema(), a), ajv.errorsText()).toBe(true);
    expect(a).toMatchObject({
      timezone: TZ,
      from: '2026-12-10',
      to: '2026-12-12',
      generatedAt: '2026-12-13T12:00:00.000Z',
      coverage: { heartbeatsFrom: null, webSlotsFrom: null, thoughtsKeptDays: 90 },
    });

    const [d1, d2, d3] = a.days;
    expect(a.days.map((d) => [d.day, d.complete])).toEqual([
      ['2026-12-10', true],
      ['2026-12-11', true],
      ['2026-12-12', true],
    ]);
    expect(d1).toMatchObject({
      thoughts: { total: 5, outward: 1, inward: 4, inferred: 1 },
      ticks: 2,
      researchRuns: 4,
      discoveryRuns: 1,
      webSlots: { used: 1, interrupted: 1, cap: 10 },
      heartbeats: { promise: 3, roam: 3, inner: 0, rest: 0, total: 6 },
      innerLifeUsd: 0.6,
      innerLifeCapUsd: 0.5,
      spendUsd: 0.6,
    });
    // The volcano question stays open and itchy; the Iceland one was answered.
    expect(d1?.readyCuriosities).toBe(1);
    expect(d2).toMatchObject({
      thoughts: { total: 0, outward: 0, inward: 0, inferred: 0 },
      webSlots: { used: 0, interrupted: 0, cap: 10 },
      heartbeats: { rest: 1, total: 1 },
    });
    expect(d3).toMatchObject({
      thoughts: { total: 2, outward: 2, inward: 0 },
      discoveryRuns: 1,
      spendUsd: 0.1,
      innerLifeUsd: 0,
    });

    expect(a.topics).toMatchObject({
      researchRuns: 4,
      selfRuns: 1,
      selfShare: 0.25,
      maxTopicShare: 0.4,
    });
    expect(a.topics.top).toEqual([
      {
        topic: ids.a,
        title: 'How do volcanoes form?',
        runs: 3,
        share: 0.75,
        about: 'world',
        visibility: { kind: 'public' },
      },
      {
        topic: ids.c,
        title: 'What makes me curious at all?',
        runs: 1,
        share: 0.25,
        about: 'self',
        visibility: { kind: 'public' },
      },
    ]);

    expect(a.repetition).toMatchObject({
      thoughts: 7,
      repeating: 3,
      longestRun: 3,
      longestRunAt: '2026-12-10T13:30:00.000Z',
      window: 6,
    });
    expect(a.repetition.clusters).toHaveLength(1);
    expect(a.repetition.clusters[0]?.size).toBe(4);
    expect(a.repetition.clusters[0]?.thoughts.map((t) => t.excerpt)).toEqual([
      'tide pools harbour creatures waiting',
      'tide pools harbour creatures again',
      'tide pools harbour creatures forever',
      'tide pools harbour creatures tonight',
    ]);

    expect(a.curiosities).toEqual({
      openAtStart: 1,
      openAtEnd: 2,
      created: 3,
      answered: 1,
      dropped: { bored: 1, crowdedOut: 0, other: 0 },
      merged: 1,
      selfShareAtEnd: 0.5,
      selfShareCap: 0.2,
      relatedLinksCreated: 1,
      nodesCreated: 3,
    });
    expect(a.promises).toEqual({
      created: 2,
      closed: 1,
      dropped: 1,
      openAtEnd: 2,
      waitingOnOther: 1,
      heartbeats: 3,
      heartbeatShare: 0.429,
    });
  });

  it('warns about each problem with the numbers behind it, most important first', () => {
    const { db, clock } = scenario();
    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, clock.now()));
    expect(a.warnings.map((w) => w.code)).toEqual([
      'repetition_run',
      'topic_dominates',
      'inward_days',
      'silent_days',
      'promise_heavy',
      'web_underuse',
      'inner_life_cap',
      'interrupted_runs',
    ]);
    const by = new Map(a.warnings.map((w) => [w.code, w]));
    expect(by.get('repetition_run')?.numbers).toEqual({ longestRun: 3, repeating: 3, thoughts: 7 });
    expect(by.get('topic_dominates')).toMatchObject({
      text: '"How do volcanoes form?" took 75% of the research (3 of 4 runs); the limit is 40%.',
      numbers: { runs: 3, researchRuns: 4, share: 0.75, maxTopicShare: 0.4 },
    });
    expect(by.get('inward_days')).toMatchObject({
      days: ['2026-12-10'],
      numbers: { days: 1, worstShare: 0.8, limit: 0.5 },
    });
    expect(by.get('silent_days')?.days).toEqual(['2026-12-11']);
    expect(by.get('promise_heavy')?.numbers).toMatchObject({ promiseHeartbeats: 3, heartbeats: 7 });
    expect(by.get('web_underuse')).toMatchObject({
      days: ['2026-12-10', '2026-12-11', '2026-12-12'],
      numbers: { days: 3, cap: 10, limitShare: 0.2 },
    });
    expect(by.get('inner_life_cap')).toMatchObject({
      days: ['2026-12-10'],
      numbers: { capUsd: 0.5 },
    });
    expect(by.get('interrupted_runs')?.numbers).toEqual({ runs: 1, webSlots: 1 });
    for (const w of a.warnings) expect(w.text).toMatch(/^\S.*\.$/);
  });

  it('a day not over yet is counted but never judged; days before a full log reach back have no counts', () => {
    const { db } = scenario();
    const noon = new Date('2026-12-12T12:00:00.000Z');
    // A heartbeat log trimmed to its limit, reaching back to the evening of day 2.
    const log = Array.from({ length: 750 }, (_, i) => ({
      at: new Date(Date.parse('2026-12-11T20:00:00.000Z') + i * 60_000).toISOString(),
      kind: 'rest',
      group: 'rest',
    }));
    db.prepare("UPDATE jobs SET state_json = ? WHERE name = 'heartbeat'").run(
      JSON.stringify({ kinds_log: log }),
    );
    const a = unwrap(buildAnalysis({ query: queryOf(db), settings: SETTINGS }, RANGE, noon));
    expect(a.days.map((d) => d.complete)).toEqual([true, true, false]);
    expect(a.coverage.heartbeatsFrom).toBe('2026-12-11T20:00:00.000Z');
    expect(a.days.map((d) => d.heartbeats === null)).toEqual([true, true, false]);
    expect(a.warnings.find((w) => w.code === 'web_underuse')?.days).toEqual([
      '2026-12-10',
      '2026-12-11',
    ]);
    // The promise heartbeats of day 1 are before the log reaches back: not counted.
    expect(a.warnings.map((w) => w.code)).not.toContain('promise_heavy');
  });

  it('warns when every day used all web slots, and stays quiet on a calm range', () => {
    const day = (n: number, used: number): AnalysisDay => ({
      day: `2026-12-0${String(n)}`,
      complete: true,
      thoughts: { total: 6, outward: 5, inward: 1, inferred: 0 },
      ticks: 6,
      researchRuns: 2,
      discoveryRuns: 1,
      webSlots: { used, interrupted: 0, cap: 4 },
      readyCuriosities: 2,
      heartbeats: { promise: 1, roam: 4, inner: 3, rest: 2, total: 10 },
      innerLifeUsd: 0.1,
      innerLifeCapUsd: 0.5,
      spendUsd: 0.3,
    });
    const base = (days: AnalysisDay[]): Omit<Analysis, 'warnings'> => ({
      contractVersion: '2.31.0',
      timezone: TZ,
      from: '2026-12-01',
      to: '2026-12-03',
      generatedAt: '2026-12-04T00:00:00.000Z',
      coverage: { heartbeatsFrom: null, webSlotsFrom: null, thoughtsKeptDays: null },
      days,
      topics: { researchRuns: 6, selfRuns: 1, selfShare: 0.167, maxTopicShare: 0.4, top: [] },
      repetition: {
        thoughts: 18,
        repeating: 1,
        share: 0.056,
        longestRun: 1,
        longestRunAt: null,
        window: 6,
        clusters: [],
      },
      curiosities: {
        openAtStart: 5,
        openAtEnd: 6,
        created: 3,
        answered: 1,
        dropped: { bored: 0, crowdedOut: 1, other: 0 },
        merged: 0,
        selfShareAtEnd: 0.167,
        selfShareCap: 0.2,
        relatedLinksCreated: 2,
        nodesCreated: 3,
      },
      promises: {
        created: 1,
        closed: 1,
        dropped: 0,
        openAtEnd: 1,
        waitingOnOther: 0,
        heartbeats: 3,
        heartbeatShare: 0.1,
      },
      impact: {
        replies: 0,
        withThought: 0,
        withFinding: 0,
        distinctThoughts: 0,
        thought: { measured: 0, median: null, under30: 0, under40: 0, under50: 0, atLeast50: 0 },
        finding: { measured: 0, median: null, under30: 0, under40: 0, under50: 0, atLeast50: 0 },
        closest: [],
      },
      influence: {
        thoughtMeasuredSince: null,
        nodesMeasuredSince: null,
        notesOpened: { chatRuns: 0, runs: 0, items: [] },
        contextNodes: null,
        vectorsSince: null,
        candidates: { finding: [], thought: [], opinion: [] },
        labels: {
          finding: { uses: 0, no: 0, unsure: 0 },
          thought: { uses: 0, no: 0, unsure: 0 },
          opinion: { uses: 0, no: 0, unsure: 0 },
        },
        reliability: [],
        vectorCost: [],
      },
      lifecycle: {
        days: [],
        openAge: { under1d: 0, d1to3: 0, d3to7: 0, over7d: 0 },
        openNeverResearched: 0,
        researchOutcomes: [],
      },
      thoughtDays: [],
      development: { measured: 0, items: [] },
      opinions: [],
      topicDays: [],
      health: { days: [] },
    });
    const none = { runs: 0, webSlots: 0 };
    expect(analysisWarnings(base([day(1, 2), day(2, 3), day(3, 1)]), none)).toEqual([]);
    expect(analysisWarnings(base([day(1, 4), day(2, 4), day(3, 4)]), none)).toEqual([
      {
        code: 'web_overuse',
        text: 'Every day used all 4 web slots: the cap, not her interest, set the pace.',
        days: ['2026-12-01', '2026-12-02', '2026-12-03'],
        numbers: { days: 3, cap: 4 },
      },
    ]);
  });

  it('refuses a bad or too long range', () => {
    const { db, clock } = scenario();
    const refuse = (from: string, to: string) => {
      const r = buildAnalysis(
        { query: queryOf(db), settings: SETTINGS },
        { from, to },
        clock.now(),
      );
      return r.ok ? undefined : r.error;
    };
    expect(refuse('2026-02-30', '2026-03-01')?.code).toBe('bad_range');
    expect(refuse('2026-11-01', '2026-12-02')?.message).toContain('at most 31');
    expect(refuse('2026-11-02', '2026-12-02')).toBeUndefined();
  });
});

describe('GET /api/v1/analysis', () => {
  type Api = Awaited<ReturnType<typeof startApi>>;
  let running: Api[] = [];
  afterEach(async () => {
    for (const s of running) await s.api.stop();
    running = [];
  });

  it('answers JSON valid against analysis.schema.json; 400 on a bad range; 503 without settings', async () => {
    const s = await startApi({ rate_limit_per_minute: 1000 }, { analysis: SETTINGS });
    running.push(s);
    const res = await s.get('/api/v1/analysis?from=2026-12-11&to=2026-12-12');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Analysis;
    const ajv = contractValidator();
    expect(ajv.validate(schema(), body), ajv.errorsText()).toBe(true);
    expect(body.days.map((d) => d.day)).toEqual(['2026-12-11', '2026-12-12']);
    const openapi = JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', 'openapi.json'), 'utf8'),
    ) as {
      paths: Record<
        string,
        { get: { responses: Record<string, { content: Record<string, { schema: object }> }> } }
      >;
    };
    const whole =
      openapi.paths['/api/v1/analysis']?.get.responses['200']?.content['application/json']?.schema;
    expect(ajv.validate(whole ?? false, body), ajv.errorsText()).toBe(true);
    expect((await s.get('/api/v1/analysis?from=2026-10-01&to=2026-12-12')).status).toBe(400);
    expect((await s.get('/api/v1/analysis?from=2026-12-12')).status).toBe(200);
    const bare = await startApi({ rate_limit_per_minute: 1000 });
    running.push(bare);
    expect((await bare.get('/api/v1/analysis?from=2026-12-12')).status).toBe(503);
  });
});
