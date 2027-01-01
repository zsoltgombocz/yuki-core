import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PUBLIC, privateTo, type MindStore, type RunTrace } from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  CONTRACT_VERSION,
  analysisBundleSchema,
  applyMindAdminAction,
  attentionSchema,
  conversationsSchema,
  createMindStepLog,
  frontsSchema,
  healthActivitySchema,
  liveEventSchema,
  mindCapabilitiesSchema,
  mindNodeListSchema,
  mindStateSchema,
  mindStepPageSchema,
  mindStimuliSchema,
  personNowSchema,
  type MindApiProviders,
  type MindNowReader,
  type ObservabilityApiDeps,
} from '../src/index.js';
import { OWNER, REPO, contractValidator, startApi } from './helpers.js';

const TAYLOR = 'discord:360000000000000002';
/** A private string that must never reach a public read. */
const CANARY = 'canary-private-zebra-7731';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
const start = async (extra: Partial<ObservabilityApiDeps> = {}): Promise<Api> => {
  const s = await startApi({ rate_limit_per_minute: 10_000 }, extra);
  running.push(s);
  return s;
};
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const priv = JSON.stringify(privateTo(OWNER));
const pub = JSON.stringify(PUBLIC);

/** One node of the new mind store, written as the store writes its rows. */
function node(
  db: Api['db'],
  n: {
    id: string;
    type: string;
    title: string;
    status: string;
    phase?: string;
    vis: string;
    person?: string;
    role?: string;
    data?: Record<string, unknown>;
    created?: string;
    updated?: string;
    dueAt?: string;
    deliveredAt?: string;
    groundId?: string;
  },
): void {
  const created = n.created ?? '2026-12-12T08:00:00.000Z';
  db.prepare(
    `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id,
       created_at, updated_at, last_touched_at, phase, due_at, delivered_at, ground_id)
     VALUES (?, ?, ?, '', ?, NULL, ?, ?, 'conversation', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    n.id,
    n.type,
    n.title,
    n.status,
    JSON.stringify(n.data ?? {}),
    n.vis,
    n.person ?? null,
    created,
    n.updated ?? created,
    n.updated ?? created,
    n.phase ?? 'active',
    n.dueAt ?? null,
    n.deliveredAt ?? null,
    n.groundId ?? null,
  );
  if (n.person !== undefined)
    db.prepare(
      'INSERT INTO mind_node_people (node_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
    ).run(n.id, n.person, n.role ?? 'owed_to', created);
}

function event(
  db: Api['db'],
  nodeId: string,
  ts: string,
  data: Record<string, unknown>,
  vis = priv,
): void {
  db.prepare(
    "INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, 'status', ?, NULL, ?)",
  ).run(ts, Date.parse(ts), nodeId, JSON.stringify(data), vis);
}

/** Commitments, a capability, a gap, asks, steps: a private world with a few public items. */
function seedMind(s: Api): void {
  const db = s.db;
  node(db, {
    id: 'C1',
    type: 'commitment',
    title: 'send the album review',
    status: 'delivered',
    phase: 'closed',
    vis: priv,
    person: OWNER,
    created: '2026-12-12T08:00:00.000Z',
    deliveredAt: '2026-12-12T09:30:00.000Z',
  });
  event(db, 'C1', '2026-12-12T08:00:00.000Z', { status: 'open' });
  event(db, 'C1', '2026-12-12T09:00:00.000Z', { status: 'fulfilled' });
  event(db, 'C1', '2026-12-12T09:30:00.000Z', { status: 'delivered' });
  node(db, {
    id: 'C2',
    type: 'commitment',
    title: `find the spare key photo ${CANARY}`,
    status: 'open',
    vis: priv,
    person: OWNER,
    created: '2026-12-12T08:30:00.000Z',
    dueAt: '2026-12-12T11:00:00.000Z',
  });
  node(db, {
    id: 'SIT1',
    type: 'situation',
    title: 'at a concert tonight',
    status: 'upcoming',
    vis: priv,
    person: OWNER,
    role: 'about',
  });
  node(db, {
    id: 'ASK1',
    type: 'ask',
    title: 'may I draw on the web?',
    status: 'asked',
    vis: priv,
    person: OWNER,
    data: { why: 'a drawing promise' },
  });
  node(db, {
    id: 'CAP1',
    type: 'capability',
    title: 'image',
    status: 'degraded',
    vis: pub,
    data: {
      name: 'image',
      purpose: 'draw pictures',
      tools: ['image_generate'],
      okCount: 3,
      failCount: 2,
      lastError: 'timeout',
    },
  });
  node(db, {
    id: 'CAP2',
    type: 'capability',
    title: 'video',
    status: 'requested',
    vis: pub,
    data: { name: 'video' },
  });
  node(db, {
    id: 'GAP1',
    type: 'gap',
    title: 'twitch',
    status: 'raised',
    vis: priv,
    data: { capability: 'twitch', detail: `watch a stream ${CANARY}`, count: 2 },
  });
  node(db, {
    id: 'CUR1',
    type: 'curiosity',
    title: 'how do tide pools form',
    status: 'open',
    vis: pub,
    created: '2026-12-12T09:00:00.000Z',
    groundId: 'EP1',
  });
  node(db, {
    id: 'CUR2',
    type: 'curiosity',
    title: 'random thing',
    status: 'open',
    vis: pub,
    created: '2026-12-12T09:10:00.000Z',
  });
  const log = createMindStepLog(db, { clock: s.clock });
  log.record({
    stimulus: { key: 'deadline:C2', kind: 'deadline', priority: 2, nodeId: 'C2', personId: OWNER },
    thought: `the key photo ${CANARY}`,
    workingSet: { items: [{ id: 'C2', score: 0.9 }], leftOut: [{ id: 'CUR2', score: 0.1 }] },
    actions: [
      { action: { kind: 'commitment_step', nodeId: 'C2' }, accepted: true },
      { action: { kind: 'fly' }, accepted: false, reason: 'off_menu' },
    ],
    runId: 'R2',
    costUsd: 0.001,
    durationMs: 1200,
    visibility: privateTo(OWNER),
  });
  const pubStep = log.record({
    stimulus: { key: 'wake', kind: 'wake', priority: 0 },
    actions: [{ action: { kind: 'rest' }, accepted: true }],
    visibility: PUBLIC,
  });
  log.setOutcome(pubStep, 0, 'rested');
}

const stateTrace = (runId: string, vis: RunTrace['visibility'], ids: string[]) => ({
  schemaVersion: 1,
  runId,
  createdAt: '2026-12-12T10:05:00.000Z',
  lane: 'discord:dm:360000000000000001',
  kind: 'chat',
  purpose: 'reply',
  visibility: vis,
  llm: [],
  tools: [],
  state: {
    text: `With you: find the spare key photo ${CANARY} (due 1 h ago)`,
    tokens: 42,
    items: ids.map((id, i) => ({ id, section: 'with_you', score: 1 - i / 10 })),
    leftOut: [{ id: 'CUR2', score: 0.05 }],
  },
});

/** Traces that carry State blocks (until the trace schema lists the field). */
const fakeTraces = {
  read: (runId: string) =>
    runId === 'R2'
      ? (stateTrace('R2', privateTo(OWNER), ['C2', 'SIT1']) as unknown as RunTrace)
      : runId === 'R1'
        ? ({
            ...stateTrace('R1', PUBLIC, ['CUR1']),
            lane: 'discord:ch:300',
            state: { text: 'Me: tide pools', tokens: 5, ids: ['CUR1'], scores: [0.7] },
          } as unknown as RunTrace)
        : undefined,
};

const providers: MindApiProviders = {
  stimuli: {
    pending: () => [
      {
        key: 'deadline:C2',
        kind: 'deadline',
        priority: 2,
        dueAt: '2026-12-12T12:05:00.000Z',
        nodeId: 'C2',
        personId: OWNER,
        summary: 'commitment due',
        audience: privateTo(OWNER),
      },
      {
        key: 'wake',
        kind: 'wake',
        priority: 0,
        dueAt: '2026-12-12T13:00:00.000Z',
        audience: PUBLIC,
      },
    ],
    running: () => ({
      key: 'day_closed',
      kind: 'day_closed',
      startedAt: '2026-12-12T11:59:00.000Z',
    }),
    nextWake: () => ({ at: '2026-12-12T13:00:00.000Z', why: 'check the drawing' }),
  },
  fronts: {
    fronts: () => [
      {
        source: 'discord_text',
        connected: true,
        lastEventAt: '2026-12-12T11:00:00.000Z',
        backlog: 0,
      },
      { source: 'voice', connected: false, detail: 'reconnecting' },
    ],
  },
  doctor: () => ({ at: '2026-12-12T06:00:00.000Z', passed: 20, failed: ['disk'], automatic: true }),
  today: () => ({ day: '2026-12-12', steps: 14, deferred: 2 }),
  update: () => ({ available: '0.27.0', current: '0.26.1' }),
};

const JSON_ROUTES: [string, z.ZodType][] = [
  ['/api/v1/mind/state', mindStateSchema],
  ['/api/v1/mind/steps', mindStepPageSchema],
  ['/api/v1/mind/stimuli', mindStimuliSchema],
  ['/api/v1/mind/capabilities', mindCapabilitiesSchema],
  ['/api/v1/mind/nodes', mindNodeListSchema],
  [`/api/v1/people/${OWNER}/now`, personNowSchema],
  ['/api/v1/fronts', frontsSchema],
  ['/api/v1/conversations', conversationsSchema],
  ['/api/v1/attention', attentionSchema],
  ['/api/v1/health/activity', healthActivitySchema],
];

describe('attention: backups', () => {
  const target = (
    backup: { at: string; ok: boolean; error?: string },
    check: { at: string; ok: boolean; error?: string } | null = null,
  ) => ({
    lastRunAt: backup.at,
    local: null,
    jobs: [],
    targets: [
      {
        name: 'offsite',
        backup,
        check,
        restoreTest: null,
        lastProblem: {
          at: '2026-12-12T09:00:00.000Z',
          step: 'backup' as const,
          code: 'exit',
          message: 'restic exited with null',
        },
      },
    ],
  });

  it('a later success of the failed step clears it, a failing check still shows, by name', async () => {
    const fixed = await start({
      backup: () => target({ at: '2026-12-12T10:00:00.000Z', ok: true }),
    });
    const a = (await (await fixed.get('/api/v1/attention')).json()) as z.infer<
      typeof attentionSchema
    >;
    expect(a.items.filter((i) => i.kind === 'backup')).toEqual([]);
    const check = await start({
      backup: () =>
        target(
          { at: '2026-12-12T10:00:00.000Z', ok: true },
          { at: '2026-12-12T11:00:00.000Z', ok: false, error: 'locked' },
        ),
    });
    const b = (await (await check.get('/api/v1/attention')).json()) as z.infer<
      typeof attentionSchema
    >;
    expect(b.items.find((i) => i.kind === 'backup')?.detail).toBe(
      'check to offsite failed: locked',
    );
  });
});

describe('monitor endpoints', () => {
  it('answer schema-valid, empty documents without providers', async () => {
    const s = await start({ traces: { read: () => undefined } });
    for (const [path, schema] of JSON_ROUTES) {
      const res = await s.get(path);
      expect(res.status, path).toBe(200);
      const body = await res.json();
      const parsed = schema.safeParse(body);
      expect(parsed.success, `${path}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true);
    }
    expect(await (await s.get('/api/v1/mind/stimuli')).json()).toEqual({
      available: false,
      pending: [],
      running: null,
      nextWake: null,
    });
    const fronts = (await (await s.get('/api/v1/fronts')).json()) as z.infer<typeof frontsSchema>;
    expect(fronts.live).toBe(false);
    expect((await s.get('/api/v1/people/discord:404/now')).status).toBe(404);
  });

  it('answer schema-valid documents with providers and a seeded mind', async () => {
    const s = await start({ mindApi: providers, traces: fakeTraces });
    seedMind(s);
    const ajv = contractValidator();
    const file = (name: string): object =>
      JSON.parse(
        readFileSync(join(REPO, 'docs', 'contracts', `${name}.schema.json`), 'utf8'),
      ) as object;
    const published: Record<string, string> = {
      '/api/v1/mind/state': 'mind-state',
      '/api/v1/mind/steps': 'mind-step-page',
      '/api/v1/mind/stimuli': 'mind-stimuli',
      '/api/v1/mind/capabilities': 'mind-capabilities',
      '/api/v1/mind/nodes': 'mind-node-list',
      [`/api/v1/people/${OWNER}/now`]: 'person-now',
      '/api/v1/fronts': 'fronts',
      '/api/v1/conversations': 'conversations',
      '/api/v1/attention': 'attention',
      '/api/v1/health/activity': 'health-activity',
    };
    const bodies = new Map<string, unknown>();
    for (const [path, schema] of JSON_ROUTES) {
      const res = await s.get(path);
      expect(res.status, path).toBe(200);
      const body = await res.json();
      bodies.set(path, body);
      expect(schema.safeParse(body).success, path).toBe(true);
      const v = ajv.compile(file(published[path] ?? ''));
      expect(v(body), `${path}: ${ajv.errorsText(v.errors)}`).toBe(true);
    }
    const state = bodies.get('/api/v1/mind/state') as z.infer<typeof mindStateSchema>;
    expect(state.items.map((i) => i.runId).sort()).toEqual(['R1', 'R2']);
    expect(state.items.find((i) => i.runId === 'R1')?.items).toEqual([
      { id: 'CUR1', section: null, score: 0.7, type: 'curiosity', title: 'how do tide pools form' },
    ]);
    const steps = bodies.get('/api/v1/mind/steps') as z.infer<typeof mindStepPageSchema>;
    expect(steps.items).toHaveLength(2);
    expect(steps.items[1]?.actions[1]).toEqual({
      action: { kind: 'fly' },
      accepted: false,
      reason: 'off_menu',
      outcome: null,
      nodes: [],
    });
    expect(steps.items[0]?.actions[0]?.outcome).toBe('rested');
    const rejected = (await (await s.get('/api/v1/mind/steps?rejected=true')).json()) as z.infer<
      typeof mindStepPageSchema
    >;
    expect(rejected.items.map((x) => x.stimulus.kind)).toEqual(['deadline']);
    const stimuli = bodies.get('/api/v1/mind/stimuli') as z.infer<typeof mindStimuliSchema>;
    expect(stimuli.nextWake?.why).toBe('check the drawing');
    expect(stimuli.pending).toHaveLength(2);
    const caps = bodies.get('/api/v1/mind/capabilities') as z.infer<typeof mindCapabilitiesSchema>;
    expect(caps.items.find((c) => c.id === 'CAP1')).toMatchObject({
      okCount: 3,
      failCount: 2,
      lastError: 'timeout',
      tools: ['image_generate'],
    });
    expect(caps.gaps[0]).toMatchObject({ capability: 'twitch', count: 2 });
    const now = bodies.get(`/api/v1/people/${OWNER}/now`) as z.infer<typeof personNowSchema>;
    // The fixture's open promise (MEM5) and thread (MEM4) are mirrored into the mind.
    expect(now.commitments.map((c) => c.id)).toEqual(['C2', 'MEM5']);
    expect(now.situations.map((c) => c.id)).toEqual(['SIT1', 'MEM4']);
    expect(now.asks.map((c) => c.id)).toEqual(['ASK1']);
    const byType = (await (
      await s.get(`/api/v1/mind/nodes?type=commitment&person=${OWNER}&phase=closed`)
    ).json()) as z.infer<typeof mindNodeListSchema>;
    expect(byType.items.map((n) => n.id)).toEqual(['C1']);
    expect(byType.items[0]?.people).toEqual([{ personId: OWNER, role: 'owed_to' }]);
    const att = bodies.get('/api/v1/attention') as z.infer<typeof attentionSchema>;
    expect(att.counts).toMatchObject({
      owner_ask: 1,
      capability_request: 1,
      capability_gap: 1,
      stale_commitment: 2,
      update: 1,
    });
    expect(att.items[0]?.severity).not.toBe('info');
    const health = bodies.get('/api/v1/health/activity') as z.infer<typeof healthActivitySchema>;
    expect(health.hours).toHaveLength(24);
    expect(health.hours.reduce((a, h) => a + h.steps, 0)).toBe(2);
    expect(health.hours.reduce((a, h) => a + h.llmSteps, 0)).toBe(1);
    expect(health.doctor).toMatchObject({ passed: 20, failed: ['disk'] });
    expect(health.today).toEqual({ day: '2026-12-12', steps: 14, deferred: 2 });
    const fronts = bodies.get('/api/v1/fronts') as z.infer<typeof frontsSchema>;
    expect(fronts).toMatchObject({ live: true, items: [{ connected: true }, { backlog: null }] });
    const convs = bodies.get('/api/v1/conversations') as z.infer<typeof conversationsSchema>;
    expect(convs.items.map((c) => c.kind).sort()).toEqual(['channel', 'dm']);
    expect(
      ((await (await s.get('/api/v1/conversations?active=true')).json()) as { items: unknown[] })
        .items,
    ).toEqual([]);
  });

  it('the mind store fits the reader the API needs', () => {
    const reader: MindNowReader = {} as MindStore;
    expect(reader).toBeDefined();
  });

  it('a public audience never sees a private item', async () => {
    const s = await start({ mindApi: providers, traces: fakeTraces });
    seedMind(s);
    const paths = [
      ...JSON_ROUTES.map(([p]) => p).filter(
        (p) => p !== '/api/v1/health/activity' && p !== '/api/v1/fronts',
      ),
      '/api/v1/mind/nodes?type=commitment,gap,ask',
    ];
    const visibilities = (v: unknown, out: unknown[] = []): unknown[] => {
      if (Array.isArray(v)) for (const x of v) visibilities(x, out);
      else if (v !== null && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          if (k === 'visibility') out.push(x);
          else visibilities(x, out);
        }
      }
      return out;
    };
    for (const p of paths) {
      const url = `${p}${p.includes('?') ? '&' : '?'}audience=public`;
      const res = await s.get(url);
      expect(res.status, url).toBe(200);
      const text = await res.text();
      expect(text, url).not.toContain(CANARY);
      for (const v of visibilities(JSON.parse(text))) expect(v, url).toEqual({ kind: 'public' });
    }
    // Taylor's own DM audience sees nothing of the owner's.
    const t = await (await s.get(`/api/v1/mind/nodes?audience=${TAYLOR}`)).text();
    expect(t).not.toContain(CANARY);
    // The owner sees the private items.
    expect(await (await s.get('/api/v1/mind/steps')).text()).toContain(CANARY);
  });

  it('streams the merged live timeline', async () => {
    const s = await start();
    seedMind(s);
    const res = await s.get('/api/v1/live/stream?resume=0-0-0-0&audience=public');
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    let text = '';
    while (reader && !text.includes('"source":"message"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value as Uint8Array);
    }
    await reader?.cancel();
    const events = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => liveEventSchema.parse(JSON.parse(l.slice(6))));
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.visibility.kind === 'public')).toBe(true);
    expect(events.some((e) => e.source === 'step' && e.title === 'step wake: rest')).toBe(true);
    expect(text).not.toContain(CANARY);
    expect(text).toMatch(/id: \d+-\d+-\d+-\d+/);
  });

  it('downloads the analysis bundle, anonymized on request', async () => {
    const s = await start({ traces: fakeTraces });
    seedMind(s);
    const res = await s.get('/api/v1/export/analysis?from=2026-12-12&anonymize=true');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain(
      'yuki-analysis-2026-12-12_2026-12-12-anon',
    );
    const text = gunzipSync(new Uint8Array(await res.arrayBuffer())).toString('utf8');
    const doc = analysisBundleSchema.parse(JSON.parse(text));
    expect(doc.anonymized).toBe(true);
    expect(text).not.toContain('Morgan');
    expect(text).not.toContain('360000000000000001');
    expect((await s.get('/api/v1/export/analysis?from=2026-12-12&to=2026-11-01')).status).toBe(400);
  });
});

describe('the contract version', () => {
  it('is 2.43.0', () => {
    expect(CONTRACT_VERSION).toBe('2.43.0');
  });
});

describe('mind admin actions', () => {
  it('validate params before any port and map refusals', () => {
    const calls: unknown[] = [];
    const ports = {
      transition: (p: unknown) => (calls.push(p), { ok: true as const, message: 'moved' }),
      answerAsk: () => ({
        ok: false as const,
        error: { code: 'not_found' as const, message: 'no such ask' },
      }),
      setMode: () => {
        throw new Error('secret stored text');
      },
    };
    expect(applyMindAdminAction(ports, 'mind_transition', { nodeId: 'C2', to: 'dropped' })).toEqual(
      { status: 'applied', code: 'ok', message: 'moved' },
    );
    expect(
      applyMindAdminAction(ports, 'mind_transition', { nodeId: '../x', to: 'dropped' }),
    ).toMatchObject({
      status: 'refused',
      code: 'invalid_request',
    });
    expect(calls).toHaveLength(1);
    expect(applyMindAdminAction(ports, 'ask_answer', { askId: 'A1', text: 'yes' })).toMatchObject({
      status: 'refused',
      code: 'not_found',
    });
    expect(applyMindAdminAction(ports, 'mode_set', {})).toMatchObject({ code: 'invalid_request' });
    expect(applyMindAdminAction(ports, 'mode_set', { paused: true })).toEqual({
      status: 'failed',
      code: 'mind_failed',
      message: 'mode_set failed',
    });
    expect(
      applyMindAdminAction(ports, 'capability_decide', { id: 'CAP2', decision: 'grant' }),
    ).toMatchObject({ code: 'not_supported' });
    expect(applyMindAdminAction(ports, 'mind_explode', {})).toMatchObject({
      code: 'unknown_action',
    });
  });
});

describe('what the admin web reads besides the node ids', () => {
  const published = (name: string): object =>
    JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', `${name}.schema.json`), 'utf8'),
    ) as object;

  it('the status says whether her initiative is paused and whether she is quiet', async () => {
    const s = await start();
    const body = (await (await s.get('/api/v1/status')).json()) as {
      initiative?: { paused: boolean; until: string | null; quiet: boolean };
    };
    expect(body.initiative).toEqual({ paused: true, until: null, quiet: false });
    const v = contractValidator().compile(published('status'));
    expect(v(body), contractValidator().errorsText(v.errors)).toBe(true);
  });

  it('puts the type and title next to node ids in State and steps, only where the audience may see them', async () => {
    const traces = {
      read: (runId: string) =>
        runId === 'R1'
          ? ({
              ...stateTrace('R1', PUBLIC, ['CUR1', 'C2']),
              lane: 'discord:ch:300',
              state: {
                text: 'Me: tide pools',
                tokens: 5,
                items: [
                  { id: 'CUR1', section: 'me', score: 0.7 },
                  { id: 'C2', section: 'me', score: 0.6 },
                ],
                leftOut: [{ id: 'ARC1', score: 0.1 }],
              },
            } as unknown as RunTrace)
          : fakeTraces.read(runId),
    };
    const s = await start({ mindApi: providers, traces });
    seedMind(s);
    node(s.db, {
      id: 'ARC1',
      type: 'curiosity',
      title: 'old archived question',
      status: 'archived',
      phase: 'closed',
      vis: pub,
    });
    createMindStepLog(s.db, { clock: s.clock }).record({
      stimulus: { key: 'node:C1', kind: 'node_changed', priority: 1, nodeId: 'C1' },
      workingSet: {
        items: [
          { id: 'CUR1', score: 0.8 },
          { id: 'C2', score: 0.7 },
          { id: 'ARC1', score: 0.2 },
        ],
        leftOut: [{ id: 'GONE', score: 0.1 }],
      },
      actions: [
        { action: { kind: 'deliver', personId: TAYLOR, nodeIds: ['CUR1', 'C2'] }, accepted: false },
        { action: { kind: 'ask_owner', askId: 'ASK1' }, accepted: false },
      ],
      visibility: PUBLIC,
    });
    const check = (name: string, body: unknown): void => {
      const ajv = contractValidator();
      const v = ajv.compile(published(name));
      expect(v(body), ajv.errorsText(v.errors)).toBe(true);
    };

    // The owner sees every title, closed and archived nodes included.
    const owner = (await (await s.get('/api/v1/mind/steps')).json()) as z.infer<
      typeof mindStepPageSchema
    >;
    check('mind-step-page', owner);
    const top = owner.items[0];
    expect(top?.stimulus).toMatchObject({
      nodeType: 'commitment',
      nodeTitle: 'send the album review',
    });
    expect(top?.workingSet?.items).toEqual([
      { id: 'CUR1', score: 0.8, type: 'curiosity', title: 'how do tide pools form' },
      { id: 'C2', score: 0.7, type: 'commitment', title: `find the spare key photo ${CANARY}` },
      { id: 'ARC1', score: 0.2, type: 'curiosity', title: 'old archived question' },
    ]);
    expect(top?.workingSet?.leftOut).toEqual([{ id: 'GONE', score: 0.1, type: null, title: null }]);
    expect(top?.actions[1]?.nodes).toEqual([
      { id: 'ASK1', type: 'ask', title: 'may I draw on the web?' },
    ]);

    // The public sees the step (it is public) but no private title.
    const pubRes = await s.get('/api/v1/mind/steps?audience=public');
    const pubText = await pubRes.text();
    expect(pubText).not.toContain(CANARY);
    expect(pubText).not.toContain('send the album review');
    const pubSteps = JSON.parse(pubText) as z.infer<typeof mindStepPageSchema>;
    check('mind-step-page', pubSteps);
    const ps = pubSteps.items[0];
    expect(ps?.stimulus).toMatchObject({ nodeId: 'C1', nodeType: null, nodeTitle: null });
    expect(ps?.workingSet?.items.map((w) => w.title)).toEqual([
      'how do tide pools form',
      null,
      'old archived question',
    ]);
    expect(ps?.actions[0]?.nodes).toEqual([
      { id: 'CUR1', type: 'curiosity', title: 'how do tide pools form' },
      { id: 'C2', type: null, title: null },
    ]);
    expect(ps?.actions[1]?.nodes).toEqual([{ id: 'ASK1', type: null, title: null }]);

    const stateText = await (await s.get('/api/v1/mind/state?audience=public')).text();
    expect(stateText).not.toContain(CANARY);
    const state = JSON.parse(stateText) as z.infer<typeof mindStateSchema>;
    check('mind-state', state);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]?.items).toEqual([
      { id: 'CUR1', section: 'me', score: 0.7, type: 'curiosity', title: 'how do tide pools form' },
      { id: 'C2', section: 'me', score: 0.6, type: null, title: null },
    ]);
    expect(state.items[0]?.leftOut).toEqual([
      { id: 'ARC1', score: 0.1, type: 'curiosity', title: 'old archived question' },
    ]);
    const ownerState = (await (await s.get('/api/v1/mind/state')).json()) as z.infer<
      typeof mindStateSchema
    >;
    expect(ownerState.items.find((i) => i.runId === 'R1')?.items[1]?.title).toBe(
      `find the spare key photo ${CANARY}`,
    );
  });

  it('active conversations carry their last messages, each through the audience', async () => {
    const s = await start();
    const put = (id: string, ts: string, role: string, text: string, vis: string): void => {
      s.db
        .prepare(
          `INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json)
           VALUES (?, 's1', ?, ?, ?, 'discord:ch:300', ?, ?)`,
        )
        .run(id, ts, role, role === 'user' ? OWNER : null, text, vis);
    };
    put('M90', '2026-12-12T11:50:00.000Z', 'user', `a private aside ${CANARY}`, priv);
    put('M91', '2026-12-12T11:55:00.000Z', 'yuki', 'x'.repeat(300), pub);
    const ownerRes = (await (await s.get('/api/v1/conversations?active=true')).json()) as z.infer<
      typeof conversationsSchema
    >;
    const v = contractValidator().compile(published('conversations'));
    expect(v(ownerRes)).toBe(true);
    expect(ownerRes.items).toHaveLength(1);
    const recent = ownerRes.items[0]?.recent ?? [];
    expect(recent.map((m) => m.text.slice(0, 16))).toEqual([
      'when does the al',
      'friday!',
      'a private aside ',
      'x'.repeat(16),
    ]);
    expect(recent[3]?.text).toHaveLength(200);
    expect(recent[2]).toMatchObject({ role: 'user', personId: OWNER });

    const pubText = await (await s.get('/api/v1/conversations?active=true&audience=public')).text();
    expect(pubText).not.toContain(CANARY);
    const pubRes = JSON.parse(pubText) as z.infer<typeof conversationsSchema>;
    expect(pubRes.items[0]?.recent?.map((m) => m.text.slice(0, 7))).toEqual([
      'when do',
      'friday!',
      'xxxxxxx',
    ]);

    const two = (await (
      await s.get('/api/v1/conversations?active=true&messages=2')
    ).json()) as z.infer<typeof conversationsSchema>;
    expect(two.items[0]?.recent).toHaveLength(2);
    const none = (await (await s.get('/api/v1/conversations?messages=0')).json()) as z.infer<
      typeof conversationsSchema
    >;
    expect(none.items.every((c) => c.recent === undefined)).toBe(true);
  });

  it('capabilities and gaps say whether they wait for the owner', async () => {
    const s = await start();
    seedMind(s);
    node(s.db, { id: 'GAP2', type: 'gap', title: 'calendar', status: 'observed', vis: pub });
    node(s.db, { id: 'GAP3', type: 'gap', title: 'maps', status: 'observed', vis: pub });
    node(s.db, { id: 'CAP3', type: 'capability', title: 'voice', status: 'missing', vis: pub });
    // GAP2 blocks the owner's private open promise C2.
    s.db
      .prepare(
        `INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
         VALUES ('EDGE_GAP2', 'C2', 'GAP2', 'blocked_by', 0, ?, '2026-12-12T08:00:00.000Z', '2026-12-12T08:00:00.000Z')`,
      )
      .run(priv);
    // The owner already declined CAP3.
    event(
      s.db,
      'CAP3',
      '2026-12-12T09:00:00.000Z',
      { status: 'missing', actor: 'owner', decision: 'decline' },
      pub,
    );
    const read = async (q = ''): Promise<z.infer<typeof mindCapabilitiesSchema>> => {
      const body = (await (await s.get(`/api/v1/mind/capabilities${q}`)).json()) as z.infer<
        typeof mindCapabilitiesSchema
      >;
      const v = contractValidator().compile(published('mind-capabilities'));
      expect(v(body)).toBe(true);
      return body;
    };
    const flags = (
      b: z.infer<typeof mindCapabilitiesSchema>,
    ): Record<string, boolean | undefined> =>
      Object.fromEntries([...b.items, ...b.gaps].map((x) => [x.id, x.needsDecision]));
    expect(flags(await read())).toEqual({
      CAP1: false,
      CAP2: true,
      CAP3: false,
      GAP1: true,
      GAP2: true,
      GAP3: false,
    });
    // The public does not learn that a private promise is blocked.
    expect(flags(await read('?audience=public'))).toEqual({
      CAP1: false,
      CAP2: true,
      CAP3: false,
      GAP2: false,
      GAP3: false,
    });
  });

  it('nodes name the moves the owner may make on them', async () => {
    const s = await start();
    seedMind(s);
    const body = (await (
      await s.get('/api/v1/mind/nodes?type=commitment,curiosity,capability')
    ).json()) as z.infer<typeof mindNodeListSchema>;
    const v = contractValidator().compile(published('mind-node-list'));
    expect(v(body)).toBe(true);
    const allowed = Object.fromEntries(body.items.map((n) => [n.id, n.allowed]));
    expect(allowed.C1).toEqual(['closed']);
    expect(allowed.C2).toEqual([
      'in_progress',
      'waiting',
      'fulfilled',
      'delivered',
      'dropped',
      'merged',
    ]);
    expect(allowed.CUR1).toEqual([
      'researching',
      'parked',
      'needs_owner',
      'needs_person',
      'answered',
      'dropped',
    ]);
    // A status outside its type's table (as written by an older store) allows no move.
    expect(allowed.CAP2).toEqual([]);
  });

  it('an audience without a colon is a stored person or a talk session, read as its person', async () => {
    const s = await start({ mindApi: providers, traces: fakeTraces });
    seedMind(s);
    const session = (id: string, person: string): void => {
      s.db
        .prepare(
          `INSERT INTO talk_sessions (id, token_hash, person_id, person_name, created_at, last_seen_at)
           VALUES (?, ?, ?, 'someone', '2026-12-12T08:00:00.000Z', '2026-12-12T08:00:00.000Z')`,
        )
        .run(id, `hash-${id}`, person);
    };
    session('tsOwner01', OWNER);
    session('tsTaylor01', TAYLOR);
    s.db
      .prepare(
        "INSERT INTO persons (id, display_name, created_at) VALUES ('localfriend', 'Friend', '2026-12-12T08:00:00.000Z')",
      )
      .run();
    const nodes = async (audience: string): Promise<{ status: number; text: string }> => {
      const res = await s.get(`/api/v1/mind/nodes?audience=${audience}`);
      return { status: res.status, text: await res.text() };
    };
    // A session sees what a DM with its person may show: Taylor's none of the owner's.
    const taylor = await nodes('tsTaylor01');
    expect(taylor.status).toBe(200);
    expect(taylor.text).not.toContain(CANARY);
    expect(JSON.parse(taylor.text)).toEqual(JSON.parse((await nodes(TAYLOR)).text));
    const owner = await nodes('tsOwner01');
    expect(owner.status).toBe(200);
    expect(owner.text).toContain(CANARY);
    // A stored person id without a colon reads as that person.
    const friend = await nodes('localfriend');
    expect(friend.status).toBe(200);
    expect(friend.text).not.toContain(CANARY);
    // An id that names nobody is refused rather than read as the owner.
    expect((await nodes('nosuchid')).status).toBe(400);
    expect((await s.get('/api/v1/mind/steps?audience=nosuchid')).status).toBe(400);
    const steps = await (await s.get('/api/v1/mind/steps?audience=tsTaylor01')).text();
    expect(steps).not.toContain(CANARY);
  });
});
