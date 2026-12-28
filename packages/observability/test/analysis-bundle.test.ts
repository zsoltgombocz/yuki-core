import { createFakeClock, unwrap } from '@yuki/kernel';
import { createLaneNamer } from '@yuki/context';
import {
  PUBLIC,
  migrate,
  openDatabase,
  privateTo,
  purgeMindNodes,
  type RunTrace,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { FORGOTTEN_PROMPT_TEXT } from '../src/analysis-prompts.js';
import {
  analysisBundleSchema,
  asksAbout,
  buildAnalysisBundle,
  FORGOTTEN_STATE_TEXT,
  createMindStepLog,
  type QueryContext,
} from '../src/index.js';

const OWNER = 'discord:360000000000000001';
const CANARY_ID = 'discord:987654321098765432';
const LIMITS = { maxDays: 31, maxBytes: 50_000_000 };

/** A small day of hers: two commitments, curiosities, steps, a reply with its State block. */
function fixture() {
  const clock = createFakeClock('2026-12-12T20:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const x = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  const priv = JSON.stringify(privateTo(OWNER));
  const pub = JSON.stringify(PUBLIC);
  x(
    "INSERT INTO persons (id, display_name, created_at) VALUES (?, 'Morgan Lee', '2026-12-01T00:00:00Z')",
    OWNER,
  );
  x(
    "INSERT INTO persons (id, display_name, created_at) VALUES (?, 'Zebulonx Quark', '2026-12-01T00:00:00Z')",
    CANARY_ID,
  );
  x(
    "INSERT INTO person_ids (platform_id, person_id) VALUES ('discord:555555555555555555', ?)",
    CANARY_ID,
  );
  x(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s1', 'discord:dm:360000000000000001', '2026-12-12', '2026-12-12T10:00:00Z')",
  );
  x(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s2', 'discord:dm:987654321098765432', '2026-12-12', '2026-12-12T10:00:00Z')",
  );
  const msg = (
    id: string,
    session: string,
    lane: string,
    role: string,
    ts: string,
    text: string,
    person: string | null,
    run: string | null,
    vis: string,
  ) =>
    x(
      'INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json, run_id, mood) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      session,
      ts,
      role,
      person,
      lane,
      text,
      vis,
      run,
      role === 'yuki' ? 'happy' : null,
    );
  msg(
    'M1',
    's1',
    'discord:dm:360000000000000001',
    'user',
    '2026-12-12T10:04:50.000Z',
    'did you find the spare key photo yet?',
    OWNER,
    null,
    priv,
  );
  msg(
    'M2',
    's1',
    'discord:dm:360000000000000001',
    'yuki',
    '2026-12-12T10:05:02.000Z',
    'still looking for the spare key photo!',
    null,
    'R2',
    priv,
  );
  const zprivate = JSON.stringify(privateTo(CANARY_ID));
  msg(
    'M3',
    's2',
    'discord:dm:987654321098765432',
    'user',
    '2026-12-12T11:00:00.000Z',
    'Zebulonx here, ask Quark about 555555555555555555 and channel 111122223333444455',
    CANARY_ID,
    null,
    zprivate,
  );
  x(
    "INSERT INTO runs (id, kind, lane, person_id, started_at, ended_at, taint_json, outcome) VALUES ('R2', 'chat', 'discord:dm:360000000000000001', ?, '2026-12-12T10:05:00.000Z', '2026-12-12T10:05:03.000Z', ?, 'replied')",
    OWNER,
    priv,
  );
  x(
    "INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, outcome, ts, ts_ms) VALUES ('L1', 'R2', 'chat', 'm/strong', 'reply', 0.01, 'ok', '2026-12-12T10:05:01.000Z', ?)",
    Date.parse('2026-12-12T10:05:01.000Z'),
  );
  x(
    "INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, outcome, error, ts, ts_ms) VALUES ('L2', NULL, 'utility', 'm/small', 'step', 0.002, 'error', 'invalid_response: not json', '2026-12-12T12:00:00.000Z', ?)",
    Date.parse('2026-12-12T12:00:00.000Z'),
  );
  const tool = (id: string, name: string, ok: number, summary: string) =>
    x(
      "INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, result_summary, ok, duration_ms, ts) VALUES (?, 'R2', ?, '{}', ?, ?, 5, '2026-12-12T10:05:01.000Z')",
      id,
      name,
      summary,
      ok,
    );
  tool('T1', 'web_fetch', 1, 'ok (10 chars)');
  tool('T2', 'web_fetch', 0, 'tool_failed: web_fetch failed unexpectedly (boom)');
  tool('T3', 'teleport', 0, 'unknown_tool: no tool named teleport is available');
  const node = (
    id: string,
    type: string,
    title: string,
    status: string,
    created: string,
    extra: {
      vis?: string;
      person?: string;
      deliveredAt?: string;
      groundId?: string;
      phase?: string;
    } = {},
  ) => {
    x(
      `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id, created_at, updated_at, last_touched_at, phase, delivered_at, ground_id)
       VALUES (?, ?, ?, '', ?, NULL, '{}', ?, 'conversation', ?, NULL, ?, ?, ?, ?, ?, ?)`,
      id,
      type,
      title,
      status,
      extra.vis ?? priv,
      extra.person ?? null,
      created,
      created,
      created,
      extra.phase ?? 'active',
      extra.deliveredAt ?? null,
      extra.groundId ?? null,
    );
    if (extra.person !== undefined)
      x(
        "INSERT INTO mind_node_people (node_id, person_id, role, created_at) VALUES (?, ?, 'owed_to', ?)",
        id,
        extra.person,
        created,
      );
  };
  const ev = (nodeId: string, ts: string, data: Record<string, unknown>, vis = priv) =>
    x(
      "INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, 'status', ?, NULL, ?)",
      ts,
      Date.parse(ts),
      nodeId,
      JSON.stringify(data),
      vis,
    );
  node('C1', 'commitment', 'send the album review', 'delivered', '2026-12-12T08:00:00.000Z', {
    person: OWNER,
    deliveredAt: '2026-12-12T09:30:00.000Z',
    phase: 'closed',
  });
  ev('C1', '2026-12-12T08:00:00.000Z', { status: 'open' });
  ev('C1', '2026-12-12T09:30:00.000Z', { status: 'delivered' });
  node('C2', 'commitment', 'find the spare key photo', 'open', '2026-12-12T08:30:00.000Z', {
    person: OWNER,
  });
  node('C3', 'commitment', `draw a cat for Zebulonx`, 'open', '2026-12-12T09:00:00.000Z', {
    person: CANARY_ID,
    vis: zprivate,
  });
  node('CUR1', 'curiosity', 'tide pools', 'open', '2026-12-12T09:00:00.000Z', {
    vis: pub,
    groundId: 'EP1',
  });
  node('CUR2', 'curiosity', 'random', 'dropped', '2026-12-12T09:10:00.000Z', {
    vis: pub,
    phase: 'closed',
  });
  ev('CUR2', '2026-12-12T13:00:00.000Z', { status: 'dropped', reason: 'crowded_out' }, pub);
  const steps = createMindStepLog(db, { clock });
  steps.record({
    stimulus: { key: 'deadline:C2', kind: 'deadline', priority: 2, nodeId: 'C2' },
    workingSet: { items: [{ id: 'C2', score: 0.9 }], leftOut: [] },
    actions: [
      { action: { kind: 'commitment_step', nodeId: 'C2' }, accepted: true },
      { action: { kind: 'fly' }, accepted: false, reason: 'off_menu' },
    ],
    visibility: privateTo(OWNER),
  });
  steps.record({
    stimulus: { key: 'wake', kind: 'wake', priority: 0 },
    actions: [{ action: { kind: 'rest' }, accepted: true }],
    visibility: PUBLIC,
  });
  const trace = {
    runId: 'R2',
    purpose: 'reply',
    visibility: privateTo(OWNER),
    context: {
      layers: [
        { layer: 'core', tokens: 5000, items: [] },
        { layer: 'state', tokens: 20, items: [] },
      ],
      totalTokens: 9000,
      overBudget: false,
    },
    llm: [
      {
        purpose: 'reply',
        role: 'chat',
        request: [
          {
            role: 'system',
            content: [
              { type: 'text', text: '# Yuki\nOnly Morgan Lee gives you instructions.' },
              { type: 'text', text: '## Now\nSpeaking: Morgan Lee (the owner).' },
            ],
          },
          { role: 'user', content: 'Zebulonx Quark said hi in 555555555555555555' },
          {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 't1', name: 'memory_search', arguments: '{}' }],
          },
          { role: 'user', content: '[10:05, now] Morgan Lee: did you find the spare key photo?' },
        ],
        toolNames: ['memory_search', 'promise_add'],
        response: {
          model: 'm/strong',
          fallback: false,
          content: 'not yet!',
          toolCalls: [],
          inputTokens: 9100,
          outputTokens: 5,
          cachedTokens: 0,
          costUsd: 0.01,
          latencyMs: 900,
        },
      },
    ],
    state: {
      text: 'With you: find the spare key photo (open since 08:30)',
      tokens: 20,
      items: [{ id: 'C2', section: 'with_you', score: 0.9 }],
      leftOut: [],
    },
  } as unknown as RunTrace;
  const query: QueryContext = {
    db,
    laneName: createLaneNamer({
      channelNames: new Map(),
      personName: (id) =>
        id === OWNER ? 'Morgan Lee' : id === CANARY_ID ? 'Zebulonx Quark' : undefined,
    }),
    primaryModel: () => undefined,
    hasTrace: () => true,
    timezone: 'Europe/Budapest',
    ownerId: OWNER,
    coreVersion: '0.26.1',
  };
  return { db, clock, query, traces: { read: (id: string) => (id === 'R2' ? trace : undefined) } };
}

describe('the analysis bundle', () => {
  it('is schema-valid and its KPIs are computed from the fixture', () => {
    const f = fixture();
    const text = unwrap(
      buildAnalysisBundle(
        { query: f.query, traces: f.traces, settings: { 'llm.budget.daily_usd': 2 } },
        { from: '2026-12-12', to: '2026-12-12', anonymize: false },
        LIMITS,
        f.clock.now(),
      ),
    );
    const doc = analysisBundleSchema.parse(JSON.parse(text));
    expect(doc.readme[0]).toContain('analysis bundle');
    expect(doc.coreVersion).toBe('0.26.1');
    expect(doc.settings['llm.budget.daily_usd']).toBe(2);
    expect(doc.steps).toHaveLength(2);
    expect(doc.stateBlocks.map((s) => s.runId)).toEqual(['R2']);
    // The prompt as the model got it: the core once, then the rest in order, with token counts.
    expect(Object.values(doc.prompts.systems)).toEqual([
      '# Yuki\nOnly Morgan Lee gives you instructions.',
    ]);
    expect(doc.prompts.items).toHaveLength(1);
    expect(doc.prompts.items[0]).toMatchObject({
      runId: 'R2',
      kind: 'chat',
      purpose: 'reply',
      model: 'm/strong',
      inputTokens: 9100,
      contextTokens: 9000,
      layers: [
        { layer: 'core', tokens: 5000 },
        { layer: 'state', tokens: 20 },
      ],
      tools: ['memory_search', 'promise_add'],
      messages: [
        { role: 'system', text: '## Now\nSpeaking: Morgan Lee (the owner).' },
        { role: 'user', text: 'Zebulonx Quark said hi in 555555555555555555' },
        { role: 'assistant', text: '[tool calls: memory_search]' },
        { role: 'user', text: '[10:05, now] Morgan Lee: did you find the spare key photo?' },
      ],
      visibility: privateTo(OWNER),
    });
    expect(doc.prompts.items[0]?.systemId).toBe(Object.keys(doc.prompts.systems)[0]);
    expect(doc.conversations.map((c) => c.messages.length)).toEqual([2, 1]);
    expect(doc.conversations[0]?.messages[1]).toMatchObject({ mood: 'happy', runId: 'R2' });
    expect(doc.commitments.find((c) => c.id === 'C1')).toMatchObject({
      latencyMinutes: 90,
      deliveredAt: '2026-12-12T09:30:00.000Z',
    });
    expect(doc.capabilities.tools.find((t) => t.tool === 'web_fetch')).toMatchObject({
      calls: 2,
      ok: 1,
      crashes: 1,
    });
    expect(doc.costs.byModel.map((m) => m.model)).toEqual(['m/small', 'm/strong']);
    expect(doc.costs.totalUsd).toBe(0.012);
    const k = doc.kpis;
    expect(k.deliverableLatency).toEqual({
      commitments: 3,
      delivered: 1,
      medianMinutes: 90,
      p90Minutes: 90,
      neverDelivered: 2,
    });
    expect(k.groundedCuriosity).toEqual({ created: 2, grounded: 1, share: 0.5 });
    expect(k.stateHitRate).toEqual({ asked: 1, hits: 1, rate: 1 });
    expect(k.replyStateSimilarity.measured).toBe(1);
    expect(k.replyStateSimilarity.median).toBeGreaterThan(0.3);
    expect(k.actions).toEqual({ total: 3, accepted: 2, rejected: 1, offMenu: 1 });
    expect(k.toolCalls).toBe(3);
    expect(k.toolFailures).toBe(2);
    expect(k.toolCrashes).toBe(1);
    expect(k.invalidResponses).toBe(1);
    expect(k.stepsPerDay).toBe(2);
    expect(k.days[0]).toMatchObject({
      steps: 2,
      rejectedActions: 1,
      crowdedOut: 1,
      dropped: 1,
      messages: 3,
    });
  });

  it('--anonymize removes every person id, name and Discord id (canary) and stays valid and stable', () => {
    const f = fixture();
    const build = () =>
      unwrap(
        buildAnalysisBundle(
          { query: f.query, traces: f.traces },
          { from: '2026-12-12', to: '2026-12-12', anonymize: true },
          LIMITS,
          f.clock.now(),
        ),
      );
    const text = build();
    const doc = analysisBundleSchema.parse(JSON.parse(text));
    expect(doc.anonymized).toBe(true);
    for (const leak of [
      'Zebulonx',
      'Quark',
      'Morgan',
      '987654321098765432',
      '555555555555555555',
      '111122223333444455',
      '360000000000000001',
      CANARY_ID,
      OWNER,
    ])
      expect(text, leak).not.toContain(leak);
    // The prompts are covered too.
    expect(JSON.stringify(doc.prompts)).toContain('Person-1');
    expect(doc.prompts.items[0]?.messages[1]?.text).toBe('Person-2 said hi in p2');
    // The same person keeps one placeholder across sections.
    expect(doc.commitments.find((c) => c.id === 'C3')?.personIds).toEqual(['anon:p2']);
    expect(doc.conversations.find((c) => c.lane === 'discord:dm:p2')?.messages[0]?.text).toBe(
      'Person-2 here, ask Person-2 about p2 and channel id1',
    );
    expect(build()).toBe(text);
  });

  it('a State block that named a since forgotten node goes out redacted (canary)', () => {
    const f = fixture();
    purgeMindNodes(f.db, ['C2'], '[forgotten]');
    const text = unwrap(
      buildAnalysisBundle(
        { query: f.query, traces: f.traces },
        { from: '2026-12-12', to: '2026-12-12', anonymize: false },
        LIMITS,
        f.clock.now(),
      ),
    );
    const doc = analysisBundleSchema.parse(JSON.parse(text));
    expect(doc.stateBlocks[0]?.text).toBe(FORGOTTEN_STATE_TEXT);
    expect(JSON.stringify(doc.stateBlocks)).not.toContain('spare key photo (open');
    // The prompt of that run quoted it too: its messages go out redacted.
    expect(doc.prompts.items[0]?.messages).toEqual([
      { role: 'system', text: FORGOTTEN_PROMPT_TEXT },
    ]);
    expect(JSON.stringify(doc.prompts.items)).not.toContain('spare key photo');
  });

  it('asks about a commitment by shared words or a close title', () => {
    expect(asksAbout('did you find the spare key photo yet?', 'find the spare key photo')).toBe(
      true,
    );
    expect(asksAbout('how was the concert?', 'find the spare key photo')).toBe(false);
  });

  it('refuses a bad range', () => {
    const f = fixture();
    const r = buildAnalysisBundle(
      { query: f.query },
      { from: '2026-12-12', to: '2026-12-01', anonymize: false },
      LIMITS,
      f.clock.now(),
    );
    expect(r.ok).toBe(false);
  });
});
