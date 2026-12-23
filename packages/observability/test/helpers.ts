import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLaneNamer } from '@yuki/context';
import {
  createFakeClock,
  createLogTee,
  createLogger,
  loadConfig,
  unwrap,
  type Config,
} from '@yuki/kernel';
import {
  PUBLIC,
  createLogStore,
  createNaploRepository,
  createTraceStore,
  migrate,
  openDatabase,
  privateTo,
  type RunTrace,
} from '@yuki/memory';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {
  createObservabilityApi,
  readConfigView,
  readNow,
  type ObservabilityApiDeps,
  type QueryContext,
} from '../src/index.js';

export const TOKEN = 'test-token-0123456789-abcdefghijklmnop';
export const OWNER = 'discord:360000000000000001';
export const REPO = join(import.meta.dirname, '..', '..', '..');
/** The example config: a full, commented config file. */
export const EXAMPLE_CONFIG = join(REPO, 'config', 'example.yaml');

/** A seeded database, stores and a running API on 127.0.0.1. */
export async function startApi(
  over: Partial<Config['observability']['api']> = {},
  extra: Partial<ObservabilityApiDeps> = {},
) {
  const base = unwrap(loadConfig(join(REPO, 'config', 'dev.yaml'), { env: {} })).config;
  const clock = createFakeClock('2026-12-12T12:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const lines: string[] = [];
  const tee = createLogTee({ write: (l: string) => void lines.push(l) });
  const logger = createLogger({ level: 'debug', destination: tee });
  const logs = createLogStore(openDatabase(':memory:'), { clock });
  const listeners = new Set<() => void>();
  tee.attach((l) => {
    logs.appendLine(l);
    for (const f of listeners) f();
  });
  const activityLog = createNaploRepository(db, { clock });
  const traces = createTraceStore({
    dir: join(mkdtempSync(join(tmpdir(), 'yuki-obs-')), 'traces'),
    retentionDays: 14,
    clock,
    logger,
  });
  seed(db);
  traces.write(trace('R2', privateTo(OWNER)));
  const laneName = createLaneNamer({
    channelNames: new Map([['300', 'general']]),
    personName: (id) => (id === OWNER ? 'Morgan' : undefined),
  });
  const query: QueryContext = {
    db,
    laneName,
    primaryModel: (role) => (role === 'chat' ? 'fake/chat' : undefined),
    hasTrace: (id) => traces.exists(id),
    timezone: 'Europe/Budapest',
    ownerId: OWNER,
  };
  const api = createObservabilityApi({
    config: { ...base.observability.api, enabled: true, host: '127.0.0.1', port: 0, ...over },
    token: TOKEN,
    clock,
    logger: logger.child({ module: 'api' }),
    query,
    traces,
    logs,
    subscribeLogs: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    activityLog,
    status: () => ({
      startedAt: '2026-12-12T11:00:00.000Z',
      uptimeSeconds: 3600,
      mode: 'normal',
      lanes: [],
      queued: 0,
      running: 0,
      pendingProactive: 0,
      outboxPending: 0,
      budget: { day: '2026-12-12', spentUsd: 0.01, dailyUsd: 2, level: 'ok' },
      logStore: true,
      traces: true,
      heartbeat: {
        total: 8,
        counts: { promise: 7, roam: 1, inner: 0, rest: 0 },
        dominant: { kind: 'promise', percent: 88 },
      },
      now: readNow(query, {
        nowMs: clock.nowMs(),
        jobRunning: 'heartbeat',
        researchingNodeId: 'N2',
      }),
    }),
    personaDir: join(REPO, 'persona'),
    promises: () => [
      {
        id: 'MEM5',
        content: 'send the band article',
        person: { id: OWNER, name: 'Morgan' },
        createdAt: '2026-12-08T10:00:00.000Z',
        status: 'waiting_on_other',
        dueAt: null,
        progressAt: '2026-12-08T10:00:00.000Z',
        heartbeatAt: '2026-12-12T09:13:00.000Z',
        stale: true,
        runId: 'R1',
      },
    ],
    closedPromises: () => [
      {
        id: 'MEM6',
        content: 'read the lyrics',
        person: { id: OWNER, name: 'Morgan' },
        status: 'done',
        closedAt: '2026-12-11T20:00:00.000Z',
        runId: 'R2',
      },
    ],
    configView: () =>
      readConfigView({
        file: EXAMPLE_CONFIG,
        exampleFile: EXAMPLE_CONFIG,
        env: { YUKI_API_TOKEN: 'set-but-never-shown' },
      }),
    backup: () => ({
      lastRunAt: '2026-12-12T03:00:00.000Z',
      local: { exportFiles: 42 },
      jobs: [
        { name: 'backup', lastRunAt: '2026-12-12T03:00:00.000Z', outcome: 'done' },
        { name: 'backup_check', lastRunAt: null, outcome: null },
        { name: 'restore_test', lastRunAt: null, outcome: null },
      ],
      targets: [
        {
          name: 'homelab',
          backup: { at: '2026-12-12T03:00:05.000Z', ok: true, snapshot: 'a1b2c3d4', files: 42 },
          check: null,
          restoreTest: null,
        },
      ],
    }),
    talkInvites: () => ({
      enabled: true,
      publicUrl: 'https://talk.example.org',
      defaultDays: 7,
      invites: [
        {
          id: 'INV1',
          personId: null,
          label: 'the book club',
          maxUses: 3,
          uses: 1,
          createdAt: '2026-12-12T09:00:00.000Z',
          expiresAt: '2026-12-19T09:00:00.000Z',
          lastUsedAt: '2026-12-12T10:00:00.000Z',
          revokedAt: null,
          state: 'open',
        },
      ],
      sessions: [
        {
          id: 'SES1',
          inviteId: 'INV1',
          via: 'invite',
          personId: 'web:P1',
          personName: 'Taylor',
          createdAt: '2026-12-12T10:00:00.000Z',
          lastSeenAt: '2026-12-12T11:00:00.000Z',
          revokedAt: null,
        },
      ],
    }),
    ...extra,
  });
  const addr = await api.start();
  const url = (path: string): string => `http://127.0.0.1:${String(addr.port)}${path}`;
  const get = (
    path: string,
    init: { method?: string; headers?: Record<string, string> } = {},
    token: string | null = TOKEN,
  ) =>
    fetch(url(path), {
      ...(init.method !== undefined ? { method: init.method } : {}),
      headers: { ...(token !== null ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
    });
  return { api, addr, url, get, db, clock, logger, lines, logs, activityLog, traces, query };
}

function trace(runId: string, visibility: RunTrace['visibility']): RunTrace {
  return {
    schemaVersion: 1,
    runId,
    createdAt: '2026-12-12T10:05:00.000Z',
    lane: 'discord:dm:360000000000000001',
    kind: 'chat',
    purpose: 'reply',
    visibility,
    outcome: 'replied',
    llm: [],
    tools: [],
    delivery: {
      status: 'delivered',
      text: 'the spare key is greenbanana42',
      at: '2026-12-12T10:05:02.000Z',
    },
  };
}

/** Two sessions, three runs, messages, calls, a reminder and a job. */
function seed(db: ReturnType<typeof openDatabase>): void {
  const x = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  x(
    "INSERT INTO persons (id, display_name, created_at) VALUES (?, 'Morgan', '2026-12-01T00:00:00Z')",
    OWNER,
  );
  x(
    "INSERT INTO persons (id, display_name, created_at, settings_json) VALUES ('discord:360000000000000002', 'Taylor', '2026-12-02T00:00:00Z', '{\"outreach\":\"reduced\"}')",
  );
  x(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s1', 'discord:ch:300', '2026-12-12', '2026-12-12T10:00:00Z')",
  );
  x(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('s2', 'discord:dm:360000000000000001', '2026-12-12', '2026-12-12T10:04:00Z')",
  );
  const run = (
    id: string,
    lane: string,
    at: string,
    outcome: string | null,
    error: string | null = null,
  ) =>
    x(
      "INSERT INTO runs (id, kind, lane, person_id, started_at, ended_at, taint_json, outcome, error) VALUES (?, 'chat', ?, ?, ?, ?, ?, ?, ?)",
      id,
      lane,
      OWNER,
      at,
      outcome === null ? null : new Date(Date.parse(at) + 2000).toISOString(),
      JSON.stringify(lane.includes(':dm:') ? privateTo(OWNER) : PUBLIC),
      outcome,
      error,
    );
  run('R1', 'discord:ch:300', '2026-12-12T10:00:01.000Z', 'replied');
  run('R2', 'discord:dm:360000000000000001', '2026-12-12T10:05:00.000Z', 'replied');
  run(
    'R3',
    'discord:ch:300',
    '2026-12-12T10:10:00.000Z',
    'llm_error',
    'all_models_failed: upstream 503',
  );
  const msg = (
    id: string,
    session: string,
    lane: string,
    role: string,
    ts: string,
    text: string,
    ev: string[],
    runId: string | null,
    platform: string | null,
  ) =>
    x(
      'INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json, event_ids_json, run_id, platform_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      session,
      ts,
      role,
      role === 'user' ? OWNER : null,
      lane,
      text,
      JSON.stringify(lane.includes(':dm:') ? privateTo(OWNER) : PUBLIC),
      JSON.stringify(ev),
      runId,
      platform,
    );
  msg(
    'M1',
    's1',
    'discord:ch:300',
    'user',
    '2026-12-12T10:00:00.000Z',
    'when does the album drop?',
    ['E1'],
    null,
    '800001',
  );
  msg(
    'M2',
    's1',
    'discord:ch:300',
    'yuki',
    '2026-12-12T10:00:03.000Z',
    'friday!',
    ['E1'],
    'R1',
    '700001',
  );
  msg(
    'M3',
    's2',
    'discord:dm:360000000000000001',
    'user',
    '2026-12-12T10:04:59.000Z',
    'remember the spare key',
    ['E2'],
    null,
    '800002',
  );
  msg(
    'M4',
    's2',
    'discord:dm:360000000000000001',
    'yuki',
    '2026-12-12T10:05:02.000Z',
    'noted',
    ['E2'],
    'R2',
    '700002',
  );
  const call = (id: string, runId: string, model: string, cost: number, outcome = 'ok') =>
    x(
      "INSERT INTO llm_calls (id, run_id, role, model, purpose, input_tokens, output_tokens, cost_usd, latency_ms, outcome, ts, ts_ms) VALUES (?, ?, 'chat', ?, 'reply', 100, 10, ?, 800, ?, '2026-12-12T10:00:02.000Z', ?)",
      id,
      runId,
      model,
      cost,
      outcome,
      Date.parse('2026-12-12T10:00:02.000Z'),
    );
  call('C1', 'R1', 'fake/chat', 0.001);
  call('C2', 'R2', 'fake/chat-fallback', 0.002);
  call('C3', 'R3', 'fake/chat', 0, 'error');
  x(
    "INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, result_summary, ok, duration_ms, ts) VALUES ('T1', 'R1', 'web_fetch', '{}', 'could not resolve host', 0, 30, '2026-12-12T10:00:02.000Z')",
  );
  x(
    "INSERT INTO reminders (id, due_at, due_ms, note, origin, requested_by, person_id, channel, visibility_json, status) VALUES ('RM1', '2026-12-13T08:00:00.000Z', ?, 'call mom', 'requested', ?, ?, 'discord:dm:360000000000000001', ?, 'pending')",
    Date.parse('2026-12-13T08:00:00.000Z'),
    OWNER,
    OWNER,
    JSON.stringify(privateTo(OWNER)),
  );
  x(
    "INSERT INTO jobs (name, last_run_at, last_outcome, state_json) VALUES ('segmenter', '2026-12-12T11:59:00.000Z', 'ok', '{\"closed\":2}')",
  );
  // Her mind: a public curiosity researched in run R1, a private one about the owner, a link and thoughts.
  const pub = JSON.stringify({ kind: 'public' });
  const priv = JSON.stringify(privateTo(OWNER));
  x(
    "INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id, created_at, updated_at, last_touched_at) VALUES ('N1', 'curiosity', 'Why do cats purr?', 'Why do cats purr?', 'answered', 0.1, '{\"answer\":\"vibration\"}', ?, 'own_thought', NULL, 'R1', '2026-12-12T09:00:00.000Z', '2026-12-12T10:00:00.000Z', '2026-12-12T10:00:00.000Z')",
    pub,
  );
  x(
    "INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id, created_at, updated_at, last_touched_at) VALUES ('N2', 'curiosity', 'Morgan band', 'How does the band rehearse?', 'open', 0.6, '{}', ?, 'conversation', ?, NULL, '2026-12-12T09:30:00.000Z', '2026-12-12T09:30:00.000Z', '2026-12-12T09:30:00.000Z')",
    priv,
    OWNER,
  );
  x(
    "INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at) VALUES ('E1', 'N2', 'N1', 'related_to', 2, ?, '2026-12-12T09:31:00.000Z', '2026-12-12T09:31:00.000Z')",
    priv,
  );
  const ev = (
    ts: string,
    node: string,
    type: string,
    data: object,
    vis: string,
    run: string | null,
  ) =>
    x(
      'INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ts,
      Date.parse(ts),
      node,
      type,
      JSON.stringify(data),
      run,
      vis,
    );
  ev(
    '2026-12-12T09:00:00.000Z',
    'N1',
    'created',
    { type: 'curiosity', title: 'Why do cats purr?', status: 'open', score: 0.7 },
    pub,
    null,
  );
  ev(
    '2026-12-12T09:30:00.000Z',
    'N2',
    'created',
    { type: 'curiosity', title: 'Morgan band', status: 'open', score: 0.6 },
    priv,
    null,
  );
  ev(
    '2026-12-12T10:00:00.000Z',
    'N1',
    'research',
    { status: 'answered', score: 0.1, prev: { status: 'open', score: 0.7 } },
    pub,
    'R1',
  );
  x(
    "INSERT INTO thoughts (id, ts, ts_ms, text, mood, node_ids_json, run_id, visibility_json) VALUES ('TH1', '2026-12-12T09:10:00.000Z', ?, 'Purring might be healing.', 'curious', '[\"N1\"]', NULL, ?)",
    Date.parse('2026-12-12T09:10:00.000Z'),
    pub,
  );
  ev('2026-12-12T09:10:00.000Z', 'N1', 'thought', { thought: 'TH1', nodes: ['N1'] }, pub, null);
  // Memories (the day before, outside the export's day): a private fact about the owner with one
  // revision, a public lore entry, a deleted fact, an open thread, promise and curiosity.
  const mem = (
    seq: number,
    id: string,
    kind: string,
    person: string | null,
    content: string,
    status: string,
    vis: string,
    at: string,
  ) =>
    x(
      'INSERT INTO memories (seq, id, kind, person_id, title, content, visibility_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)',
      seq,
      id,
      kind,
      person,
      content,
      vis,
      status,
      at,
      at,
    );
  mem(
    1,
    'MEM1',
    'person_fact',
    OWNER,
    'Morgan plays bass in a band.',
    'open',
    priv,
    '2026-12-11T09:40:00.000Z',
  );
  mem(
    2,
    'MEM2',
    'lore',
    null,
    'The album drops on friday.',
    'open',
    pub,
    '2026-12-11T09:50:00.000Z',
  );
  mem(
    3,
    'MEM3',
    'person_fact',
    OWNER,
    'Morgan once played drums.',
    'deleted',
    priv,
    '2026-12-11T09:55:00.000Z',
  );
  mem(
    4,
    'MEM4',
    'thread',
    OWNER,
    'Morgan is moving flats next week.',
    'open',
    priv,
    '2026-12-11T09:45:00.000Z',
  );
  mem(
    5,
    'MEM5',
    'promise',
    OWNER,
    'send the band article',
    'open',
    priv,
    '2026-12-11T09:46:00.000Z',
  );
  mem(
    6,
    'MEM6',
    'curiosity',
    OWNER,
    'What does Morgan rehearse?',
    'open',
    priv,
    '2026-12-11T09:47:00.000Z',
  );
  x(
    "INSERT INTO memory_revisions (id, memory_id, rev, content, title, status, visibility_json, changed_by_run_id, reason, ts) VALUES ('MR1', 'MEM1', 1, 'Morgan plays guitar.', NULL, 'open', ?, 'R2', 'corrected', '2026-12-11T09:40:00.000Z')",
    pub,
  );
  // A weekly merge proposal: MEM6 into MEM1 (open), and one whose source is gone (stale).
  x(
    "INSERT INTO merge_proposals (id, created_at, kind, target_id, source_id, similarity, visibility_json, status) VALUES ('MP1', '2026-12-11T10:00:00.000Z', 'person_fact', 'MEM1', 'MEM6', 0.93, ?, 'open')",
    priv,
  );
  x(
    "INSERT INTO merge_proposals (id, created_at, kind, target_id, source_id, similarity, visibility_json, status, decided_at) VALUES ('MP2', '2026-12-10T10:00:00.000Z', 'lore', 'MEM2', 'GONE', 0.9, ?, 'stale', '2026-12-10T11:00:00.000Z')",
    pub,
  );
}

/** ajv over the published files in docs/contracts. */
export function contractValidator() {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  return ajv;
}
