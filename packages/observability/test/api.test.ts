import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIdGenerator, isAllowedApiHost, parseConfig, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createContentRepository,
  createMindRepository,
  createProductionRepository,
  createTaint,
} from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ROUTES,
  type RouteDef,
  createObservabilityApi,
  generateContractFiles,
  CONTRACTS,
  CONTRACT_VERSION,
  readNow,
  costOrigin,
} from '../src/index.js';
import { OWNER, REPO, TOKEN, contractValidator, startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
const start = async (...a: Parameters<typeof startApi>): Promise<Api> => {
  const s = await startApi(...a);
  running.push(s);
  return s;
};
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const concrete = (path: string): string =>
  path
    .replace('/runs/{id}', '/runs/R1')
    .replace('/messages/{id}', '/messages/700001')
    .replace('/mind/nodes/{id}', '/mind/nodes/N1')
    .replace('/memories/{id}', '/memories/MEM1')
    .replace('/people/{id}', `/people/${OWNER}`);

describe('mind', () => {
  it('serves the graph now and as it was, the events, one node with its run cost, and the thoughts', async () => {
    const s = await start();
    const now = (await (await s.get('/api/v1/mind/graph')).json()) as {
      nodes: { id: string; status: string; score: number }[];
      edges: { from: string; to: string }[];
      people: { id: string; name: string }[];
      lastEventId: number;
    };
    // Besides her own nodes, the mind holds the old rows copied into it (memories
    // keep their ids) and one anchor per person.
    expect(now.nodes.map((n) => n.id).sort()).toEqual([
      'MEM1',
      'MEM4',
      'MEM5',
      'MEM6',
      'N1',
      'N2',
      'person:discord:360000000000000001',
      'person:discord:360000000000000002',
    ]);
    expect(now.edges.filter((e) => !e.to.startsWith('person:'))).toMatchObject([
      { from: 'N2', to: 'N1' },
    ]);
    // Both people now have nodes (their anchors); the copied memories have their created events.
    expect(now.people.map((p) => p.name)).toEqual(['Morgan', 'Taylor']);
    expect(now.lastEventId).toBe(8);
    // Before the research run N1 was open and itchy; N2 did not exist yet.
    const then = (await (
      await s.get('/api/v1/mind/graph?to=2026-12-12T09:15:00.000Z')
    ).json()) as typeof now;
    // Her own nodes (the copied memories and the anchors were there already).
    expect(then.nodes.filter((n) => /^N\d$/.test(n.id))).toMatchObject([
      { id: 'N1', status: 'open', score: 0.7 },
    ]);
    expect(then.edges.filter((e) => !e.to.startsWith('person:'))).toEqual([]);
    const ev = (await (await s.get('/api/v1/mind/events?after=1&limit=2')).json()) as {
      items: { id: number; type: string; thought?: { text: string } }[];
      nextAfter: number | null;
    };
    expect(ev.items.map((e) => e.id)).toEqual([2, 3]);
    expect(ev.nextAfter).toBe(3);
    const last = (await (await s.get('/api/v1/mind/events?after=3')).json()) as typeof ev;
    expect(last.items[0]?.thought?.text).toBe('Purring might be healing.');
    const node = (await (await s.get('/api/v1/mind/nodes/N1')).json()) as {
      runs: { runId: string; costUsd: number }[];
      thoughts: { id: string }[];
    };
    expect(node.runs).toEqual([{ runId: 'R1', at: '2026-12-12T10:00:02.000Z', costUsd: 0.001 }]);
    expect(node.thoughts.map((t) => t.id)).toEqual(['TH1']);
    expect((await s.get('/api/v1/mind/nodes/NOPE')).status).toBe(404);
    const th = (await (await s.get('/api/v1/mind/thoughts')).json()) as {
      items: { text: string }[];
    };
    expect(th.items.map((t) => t.text)).toEqual(['Purring might be healing.']);
  });
});

describe('memories', () => {
  type Page = {
    items: { id: string; personName: string | null; revisions: number; visibility: unknown }[];
    nextCursor: string | null;
  };
  it('lists every live memory newest first with labels, searches the text, filters, and pages', async () => {
    const s = await start();
    const ids = async (q: string) =>
      ((await (await s.get(`/api/v1/memories${q}`)).json()) as Page).items.map((m) => m.id);
    expect(await ids('')).toEqual(['MEM2', 'MEM6', 'MEM5', 'MEM4', 'MEM1']);
    const all = (await (await s.get('/api/v1/memories')).json()) as Page;
    expect(all.items.find((m) => m.id === 'MEM1')).toMatchObject({
      personName: 'Morgan',
      revisions: 1,
      visibility: { kind: 'private', audience: [OWNER] },
    });
    // Deleted entries never come back, not even by search.
    expect(await ids('?q=drums')).toEqual([]);
    expect(await ids('?q=bass%20band')).toEqual(['MEM1', 'MEM5']);
    expect(await ids('?kind=lore')).toEqual(['MEM2']);
    expect(await ids('?person=Morgan&kind=person_fact')).toEqual(['MEM1']);
    expect(await ids('?status=done')).toEqual([]);
    expect(await ids('?q=%2A%2A')).toEqual([]);
    const p1 = (await (await s.get('/api/v1/memories?limit=3')).json()) as Page;
    expect(p1.items).toHaveLength(3);
    const p2 = (await (
      await s.get(`/api/v1/memories?limit=3&cursor=${String(p1.nextCursor)}`)
    ).json()) as Page;
    expect(p2.items.map((m) => m.id)).toEqual(['MEM4', 'MEM1']);
    expect(p2.nextCursor).toBeNull();
  });

  it('shows one memory with its revisions newest first; 404 when deleted or unknown', async () => {
    const s = await start();
    const d = (await (await s.get('/api/v1/memories/MEM1')).json()) as {
      memory: { content: string };
      revisions: { rev: number; content: string; changedByRunId: string; reason: string }[];
    };
    expect(d.memory.content).toBe('Morgan plays bass in a band.');
    expect(d.revisions).toMatchObject([
      { rev: 1, content: 'Morgan plays guitar.', changedByRunId: 'R2', reason: 'corrected' },
    ]);
    expect((await s.get('/api/v1/memories/MEM3')).status).toBe(404);
    expect((await s.get('/api/v1/memories/NOPE')).status).toBe(404);
  });
});

describe('people', () => {
  it('lists every person, the most recent DM first, with outreach and counts', async () => {
    const s = await start();
    const body = (await (await s.get('/api/v1/people')).json()) as {
      items: Record<string, unknown>[];
    };
    expect(body.items).toEqual([
      {
        id: OWNER,
        name: 'Morgan',
        isOwner: true,
        outreach: 'enabled',
        lastDmAt: '2026-12-12T10:05:02.000Z',
        lastHeardAt: '2026-12-12T10:04:59.000Z',
        counts: { openThreads: 1, openPromises: 1, curiosities: 1, facts: 1 },
        // N2, the four memories copied into her mind, and the person's anchor.
        mindNodes: 6,
        // Live by type: the copied thread, promise, curiosity and fact, N2 and the anchor.
        liveNodes: { commitment: 1, curiosity: 2, fact: 1, person: 1, situation: 1 },
      },
      {
        id: 'discord:360000000000000002',
        name: 'Taylor',
        isOwner: false,
        outreach: 'reduced',
        lastDmAt: null,
        lastHeardAt: null,
        counts: { openThreads: 0, openPromises: 0, curiosities: 0, facts: 0 },
        // The person's anchor.
        mindNodes: 1,
        liveNodes: { person: 1 },
      },
    ]);
  });

  it('shows one person with threads, promises, curiosities, facts, mind nodes and turns, each labelled', async () => {
    const s = await start();
    const d = (await (await s.get(`/api/v1/people/${encodeURIComponent(OWNER)}`)).json()) as {
      threads: { id: string }[];
      promises: { id: string; stale: boolean; visibility: unknown }[];
      curiosities: { id: string }[];
      facts: { id: string; visibility: unknown }[];
      mindNodes: { id: string; visibility: unknown }[];
      runs: { runId: string; personName: string }[];
    };
    expect(d.threads.map((m) => m.id)).toEqual(['MEM4']);
    expect(d.promises).toMatchObject([
      { id: 'MEM5', stale: true, visibility: { kind: 'private', audience: [OWNER] } },
    ]);
    expect(d.curiosities.map((m) => m.id)).toEqual(['MEM6']);
    expect(d.facts.map((m) => m.id)).toEqual(['MEM1']);
    expect(d.mindNodes[0]).toMatchObject({
      id: 'N2',
      visibility: { kind: 'private', audience: [OWNER] },
    });
    // The memories copied into her mind keep their ids; the anchor comes last.
    expect(d.mindNodes.map((n) => n.id)).toEqual([
      'N2',
      'MEM6',
      'MEM5',
      'MEM4',
      'MEM1',
      `person:${OWNER}`,
    ]);
    expect(d.runs.map((r) => r.runId)).toEqual(['R3', 'R2', 'R1']);
    expect(d.runs[0]?.personName).toBe('Morgan');
    expect((await s.get('/api/v1/people/discord:404')).status).toBe(404);
  });
});

describe('global search', () => {
  type Hit = { id: string; kind: string; visibility: unknown; personName: string | null };
  type Result = Record<
    'people' | 'memories' | 'messages' | 'promises' | 'runs' | 'mindNodes',
    Hit[]
  >;
  const ids = (r: Result) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.map((h) => h.id)]));

  it('finds people, memories, messages, promises, runs and mind nodes, grouped and labelled', async () => {
    const s = await start();
    const res = await s.get('/api/v1/search?q=band');
    const body = (await res.json()) as Result;
    const ajv = contractValidator();
    const schema = JSON.parse(
      readFileSync(join(REPO, 'docs', 'contracts', 'search-result.schema.json'), 'utf8'),
    ) as object;
    expect(ajv.validate(schema, body), ajv.errorsText()).toBe(true);
    expect(ids(body)).toEqual({
      people: [],
      memories: ['MEM1'],
      messages: [],
      promises: ['MEM5'],
      runs: [],
      // The fact and the promise also live in her mind now (same ids).
      mindNodes: ['N2', 'MEM5', 'MEM1'],
    });
    expect(body.memories[0]).toMatchObject({
      kind: 'person_fact',
      personName: 'Morgan',
      visibility: { kind: 'private', audience: [OWNER] },
    });
    const morgan = (await (await s.get('/api/v1/search?q=morgan&limit=1')).json()) as Result;
    expect(morgan.people).toMatchObject([{ id: OWNER, kind: 'person', visibility: null }]);
    expect(morgan.memories).toHaveLength(1);
    const album = (await (await s.get('/api/v1/search?q=album')).json()) as Result;
    expect(album.messages).toMatchObject([{ id: 'M1', kind: 'user', personName: 'Morgan' }]);
    expect(album.runs.map((h) => h.id)).toEqual(['R1']);
    expect(album.memories.map((h) => h.id)).toEqual(['MEM2']);
    const run = (await (await s.get('/api/v1/search?q=R2')).json()) as Result;
    expect(run.runs[0]).toMatchObject({ id: 'R2', visibility: { kind: 'private' } });
  });

  it('escapes LIKE wildcards and survives punctuation-only queries; no q is empty', async () => {
    const s = await start();
    const pct = (await (await s.get('/api/v1/search?q=%25')).json()) as Result;
    expect(Object.values(ids(pct)).flat()).toEqual([]);
    const stars = await s.get('/api/v1/search?q=%22%2A%29(');
    expect(stars.status).toBe(200);
    const none = (await (await s.get('/api/v1/search')).json()) as Result;
    expect(Object.values(ids(none)).flat()).toEqual([]);
    expect((await s.get(`/api/v1/search?q=${'x'.repeat(201)}`)).status).toBe(400);
  });
});

describe('status: right now', () => {
  it('shows runs in flight, lanes that moved today, the running job and the curiosity researched', async () => {
    const s = await start();
    s.db
      .prepare(
        "INSERT INTO runs (id, kind, lane, person_id, started_at, taint_json) VALUES ('R9', 'chat', 'discord:dm:360000000000000001', ?, '2026-12-12T11:59:00.000Z', '{\"kind\":\"public\"}')",
      )
      .run(OWNER);
    // A run left unfinished long ago (a crash) is not "running now".
    s.db
      .prepare(
        "INSERT INTO runs (id, kind, lane, started_at, taint_json) VALUES ('R0', 'heartbeat', NULL, '2026-12-12T08:00:00.000Z', '{\"kind\":\"public\"}')",
      )
      .run();
    const status = (await (await s.get('/api/v1/status')).json()) as { now: unknown };
    expect(status.now).toEqual({
      running: [
        {
          runId: 'R9',
          lane: 'discord:dm:360000000000000001',
          laneName: 'discord DM with Morgan',
          kind: 'chat',
          since: '2026-12-12T11:59:00.000Z',
        },
      ],
      lanes: [
        {
          lane: 'discord:dm:360000000000000001',
          laneName: 'discord DM with Morgan',
          lastMessageAt: '2026-12-12T10:05:02.000Z',
        },
        {
          lane: 'discord:ch:300',
          laneName: 'discord #general',
          lastMessageAt: '2026-12-12T10:00:03.000Z',
        },
      ],
      jobRunning: 'heartbeat',
      research: { nodeId: 'N2', title: 'Morgan band' },
      scheduler: 'unified',
      queue: [],
    });
    // A research node left in the job state means nothing when no job runs.
    expect(
      readNow(s.query, {
        nowMs: s.clock.nowMs(),
        jobRunning: null,
        researchingNodeId: 'N2',
      }).research,
    ).toBeNull();
  });
});

describe('costs by origin and promises with their runs', () => {
  it('sorts spend into inner life, upkeep and chat, and lists recently closed promises', async () => {
    expect(costOrigin('mind_tick', true)).toBe('inner_life');
    expect(costOrigin('nightly-public', false)).toBe('upkeep');
    expect(costOrigin('segment_facts', false)).toBe('upkeep');
    expect(costOrigin('reply', false)).toBe('chat');
    const s = await start();
    const costs = (await (await s.get('/api/v1/costs?since=2026-12-01T00:00:00Z')).json()) as {
      byOrigin: { origin: string; costUsd: number }[];
    };
    expect(costs.byOrigin.every((r) => r.origin === 'chat')).toBe(true);
    expect(costs.byOrigin.reduce((a, r) => a + r.costUsd, 0)).toBeCloseTo(0.003, 6);
    const promises = (await (await s.get('/api/v1/promises')).json()) as {
      items: { runId: string | null }[];
      recentlyClosed: { id: string; status: string; runId: string | null }[];
    };
    expect(promises.items[0]?.runId).toBe('R1');
    expect(promises.recentlyClosed).toEqual([
      expect.objectContaining({ id: 'MEM6', status: 'done', runId: 'R2' }),
    ]);
  });
});

describe('binding', () => {
  it('listens only on the configured address', async () => {
    const s = await start();
    expect(s.addr.host).toBe('127.0.0.1');
    const other = Object.values(networkInterfaces())
      .flat()
      .find((i) => i?.family === 'IPv4' && !i.internal)?.address;
    if (other !== undefined) {
      const refused = await new Promise<boolean>((resolve) => {
        const sock = connect({ host: other, port: s.addr.port });
        sock.once('connect', () => {
          sock.destroy();
          resolve(false);
        });
        sock.once('error', () => {
          resolve(true);
        });
      });
      expect(refused).toBe(true);
    }
  });

  it('accepts any single IP address (no network assumption), never a wildcard or a name', () => {
    for (const h of [
      '127.0.0.1',
      '::1',
      '100.64.0.1',
      'fd7a:115c:a1e0::1',
      '192.168.1.10',
      '10.0.0.2',
      'fe80::1',
    ])
      expect(isAllowedApiHost(h)).toBe(true);
    for (const h of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '', 'localhost', 'example.com'])
      expect(isAllowedApiHost(h)).toBe(false);
    const base = { observability: { api: { enabled: true, host: '0.0.0.0' } } };
    const r = parseConfig(base, { env: {} });
    expect(r.ok).toBe(false);
  });

  it('refuses to start with a bad host or a short token', async () => {
    const s = await start();
    const cfg = {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token_env: 'X',
      rate_limit_per_minute: 10,
      max_page_size: 10,
      max_response_bytes: 1000,
      max_streams: 1,
      cors_origins: [],
      export_max_days: 31,
      export_max_bytes: 1_000_000,
    };
    const deps = {
      token: TOKEN,
      clock: s.clock,
      logger: s.logger,
      query: {
        db: s.db,
        laneName: () => ({ platform: 'x', name: 'y' }),
        primaryModel: () => undefined,
        hasTrace: () => false,
        timezone: 'UTC',
      },
      activityLog: s.activityLog,
      status: () => {
        throw new Error('unused');
      },
    };
    expect(() => createObservabilityApi({ ...deps, config: { ...cfg, host: '0.0.0.0' } })).toThrow(
      /not one IP address/,
    );
    expect(() => createObservabilityApi({ ...deps, config: cfg, token: 'short' })).toThrow(
      /32 characters/,
    );
  });
});

describe('authentication', () => {
  it('every endpoint answers 401 without or with a wrong token', async () => {
    const s = await start({ rate_limit_per_minute: 1000 });
    for (const r of ROUTES) {
      for (const token of [null, 'wrong-token-wrong-token-wrong-token', `${TOKEN}x`]) {
        const res = await s.get(concrete(r.path), {}, token);
        expect(res.status, `${r.path} with ${String(token)}`).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer');
        expect(await res.json()).toEqual({
          error: { code: 'unauthorized', message: 'missing or wrong bearer token' },
        });
      }
    }
    const basic = await s.get(
      '/api/v1/status',
      { headers: { authorization: `Basic ${TOKEN}` } },
      null,
    );
    expect(basic.status).toBe(401);
  });

  it('has no write endpoints', async () => {
    const s = await start();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect((await s.get('/api/v1/turns', { method })).status).toBe(405);
      expect((await s.get('/api/v1/turns', { method }, null)).status).toBe(401);
    }
  });

  it('logs every access, never the token', async () => {
    const s = await start();
    await s.get('/api/v1/turns?lane=general');
    await s.get('/api/v1/status', {}, null);
    const access = s.lines
      .filter((l) => l.includes('"api access"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(access).toEqual([
      expect.objectContaining({
        module: 'api',
        method: 'GET',
        path: '/api/v1/turns',
        query: '?lane=general',
        status: 200,
      }),
      expect.objectContaining({ path: '/api/v1/status', status: 401 }),
    ]);
    expect(s.lines.join('\n')).not.toContain(TOKEN);
  });
});

describe('filters', () => {
  const INVALID: Record<string, string> = {
    since: 'yesterday',
    until: '2026-13-01',
    q: '',
    cursor: '%%%',
    limit: '0',
    lane: '',
    channel: '',
    person: '',
    outcome: 'Bad!',
    kind: 'Bad!',
    level: 'loud',
    module: 'Bad Module',
    run_id: '../x',
    event_id: 'a b',
    category: 'nope',
    role: 'Bad!',
    model: '',
    status: 'nope',
    after_id: 'x',
    from: 'yesterday',
    to: '2026-13-01',
    traces: 'yes',
    trace: 'yes',
    conversation: 'yes',
    types: 'Bad Types!',
    after: 'x',
    before: 'yesterday',
    audience: 'nobody at all',
    type: 'Bad!',
    phase: 'sleeping',
    rejected: 'yes',
    active: 'yes',
    messages: '21',
    resume: '1-2',
    anonymize: 'yes',
    hours: '0',
    days: '99',
  };

  it('every endpoint validates every filter it takes', async () => {
    const s = await start({ rate_limit_per_minute: 10_000 });
    for (const r of ROUTES) {
      // The talk page's routes take the talk token (their own tests).
      if ((r as RouteDef).method === 'POST' || r.path.startsWith('/api/v1/talk/')) continue;
      const shape = (r.query as unknown as z.ZodObject).shape as Record<string, unknown>;
      for (const key of Object.keys(shape)) {
        expect(INVALID, `invalid value for ${key}`).toHaveProperty(key);
        const res = await s.get(
          `${concrete(r.path)}?${key}=${encodeURIComponent(INVALID[key] ?? '')}`,
        );
        expect(res.status, `${r.path}?${key}`).toBe(400);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe('bad_request');
      }
      expect((await s.get(`${concrete(r.path)}?bogus=1`)).status, `${r.path} unknown`).toBe(400);
    }
    expect((await s.get('/api/v1/turns?lane=a&lane=b')).status).toBe(400);
    expect(
      (await s.get('/api/v1/turns?since=2026-12-12T10:00:00Z&until=2026-12-12T09:00:00Z')).status,
    ).toBe(400);
    expect((await s.get('/api/v1/runs/..%2Fetc')).status).toBe(400);
  });

  it('turns filter by range, lane name, person, outcome and text, newest first, paged', async () => {
    const s = await start();
    const ids = async (q: string) =>
      (
        (await (await s.get(`/api/v1/turns${q}`)).json()) as { items: { runId: string }[] }
      ).items.map((t) => t.runId);
    expect(await ids('')).toEqual(['R3', 'R2', 'R1']);
    expect(await ids('?lane=%23general')).toEqual(['R3', 'R1']);
    expect(await ids('?channel=DM%20with%20Morgan')).toEqual(['R2']);
    expect(await ids('?person=Morgan&outcome=replied')).toEqual(['R2', 'R1']);
    expect(
      await ids(`?person=${OWNER}&since=2026-12-12T10:04:00Z&until=2026-12-12T10:06:00Z`),
    ).toEqual(['R2']);
    expect(await ids('?q=ALBUM')).toEqual(['R1']);
    expect(await ids('?q=upstream')).toEqual(['R3']);
    const p1 = (await (await s.get('/api/v1/turns?limit=2')).json()) as {
      items: { runId: string }[];
      nextCursor: string;
    };
    expect(p1.items.map((t) => t.runId)).toEqual(['R3', 'R2']);
    const p2 = (await (await s.get(`/api/v1/turns?limit=2&cursor=${p1.nextCursor}`)).json()) as {
      items: { runId: string }[];
      nextCursor: null;
    };
    expect(p2).toMatchObject({ items: [{ runId: 'R1' }], nextCursor: null });
  });

  it('counts turns for the same filters as /turns, by kind and outcome, with their cost', async () => {
    const s = await start();
    const stats = async (q: string) => await (await s.get(`/api/v1/turns/stats${q}`)).json();
    expect(await stats('')).toEqual({
      total: 3,
      byKind: { chat: 3 },
      byOutcome: { replied: 2, llm_error: 1 },
      costUsd: 0.003,
    });
    expect(await stats('?lane=%23general')).toMatchObject({ total: 2, costUsd: 0.001 });
    expect(await stats('?person=Morgan&outcome=replied&q=album')).toMatchObject({ total: 1 });
    expect(await stats('?kind=heartbeat')).toEqual({
      total: 0,
      byKind: {},
      byOutcome: {},
      costUsd: 0,
    });
  });

  it('filters the activity log by person and counts lines per category', async () => {
    const s = await start();
    const line = (category: 'result' | 'decision' | 'memory', runId: string | null, text: string) =>
      s.activityLog.append({ category, type: 't', lane: null, runId, text, link: null });
    line('result', 'R2', '📝 reply sent · run R2');
    line('decision', null, `🧭 outreach decision · person ${OWNER}`);
    line('decision', null, `🧭 outreach decision · person ${OWNER}9`);
    line('memory', 'R1', '🧠 notes write · run R1');
    s.activityLog.append({
      category: 'result',
      type: 't',
      lane: 'discord:dm:360000000000000001',
      runId: null,
      text: '📝 delivery recovered',
      link: null,
    });
    const page = (await (
      await s.get(`/api/v1/activity-log?person=${encodeURIComponent(OWNER)}`)
    ).json()) as { items: { text: string }[] };
    // R1 is a public channel run, but its person is the owner too: the run counts.
    expect(page.items.map((e) => e.text)).toEqual([
      '📝 delivery recovered',
      '🧠 notes write · run R1',
      `🧭 outreach decision · person ${OWNER}`,
      '📝 reply sent · run R2',
    ]);
    const none = (await (
      await s.get('/api/v1/activity-log?person=discord:360000000000000002')
    ).json()) as { items: unknown[] };
    expect(none.items).toEqual([]);
    const stats = (await (await s.get('/api/v1/activity-log/stats?person=Morgan')).json()) as {
      total: number;
      byCategory: Record<string, number>;
    };
    expect(stats.total).toBe(4);
    expect(stats.byCategory).toMatchObject({ result: 2, decision: 1, memory: 1, alert: 0 });
    const all = (await (await s.get('/api/v1/activity-log/stats?category=decision')).json()) as {
      total: number;
    };
    expect(all.total).toBe(2);
  });

  it('resolves Discord message ids to runs', async () => {
    const s = await start();
    expect(await (await s.get('/api/v1/messages/700002/run')).json()).toEqual({
      messageId: '700002',
      runId: 'R2',
    });
    expect(await (await s.get('/api/v1/messages/800001/run')).json()).toEqual({
      messageId: '800001',
      runId: 'R1',
    });
    expect((await s.get('/api/v1/messages/999/run')).status).toBe(404);
  });
});

describe('limits', () => {
  it('rate limits per client, authenticated or not', async () => {
    const s = await start({ rate_limit_per_minute: 5 });
    const codes = [];
    for (let i = 0; i < 7; i++)
      codes.push((await s.get('/api/v1/status', {}, i % 2 === 0 ? TOKEN : null)).status);
    expect(codes.slice(5)).toEqual([429, 429]);
    s.clock.advance(60_000);
    expect((await s.get('/api/v1/status')).status).toBe(200);
  });

  it('caps page size and response bytes', async () => {
    const s = await start({ max_page_size: 2, max_response_bytes: 2500 });
    const all = (await (await s.get('/api/v1/turns?limit=1000')).json()) as {
      items: unknown[];
      nextCursor: string | null;
    };
    expect(all.items.length).toBeLessThanOrEqual(2);
    expect(all.nextCursor).not.toBeNull();
    const detail = await s.get('/api/v1/runs/R1');
    expect(detail.status).toBe(200);
    const small = await start({ max_response_bytes: 200 });
    expect((await small.get('/api/v1/runs/R1')).status).toBe(413);
  });
});

describe('owner-only private content', () => {
  it('serves a private trace to the owner token, and logs the access', async () => {
    const s = await start();
    const res = await s.get('/api/v1/runs/R2/trace');
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('greenbanana42');
    expect(s.lines.some((l) => l.includes('"path":"/api/v1/runs/R2/trace"'))).toBe(true);
    expect((await s.get('/api/v1/runs/R2/trace', {}, null)).status).toBe(401);
  });
});

describe('live log tail (SSE)', () => {
  type Ev = { id: number; level: string; module: string | null; runId: string | null; msg: string };
  async function read(res: Response, n: number): Promise<Ev[]> {
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    const dec = new TextDecoder();
    let buf = '';
    const out: Ev[] = [];
    type Chunk = { value?: Uint8Array; done: boolean };
    while (out.length < n) {
      const { value, done } = (await reader.read()) as Chunk;
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split('\n').find((l) => l.startsWith('data: '));
        if (data !== undefined) out.push(JSON.parse(data.slice(6)) as Ev);
      }
    }
    await reader.cancel();
    return out;
  }

  it('streams only events that match the filters', async () => {
    const s = await start();
    const res = await s.get('/api/v1/logs/stream?level=warn&module=runner');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const runner = s.logger.child({ module: 'runner' });
    const other = s.logger.child({ module: 'outbox' });
    runner.info('not loud enough');
    other.warn('wrong module');
    runner.warn({ run_id: 'R9' }, 'match one');
    runner.error('match two');
    const got = await read(res, 2);
    expect(got.map((e) => e.msg)).toEqual(['match one', 'match two']);
    expect(got[0]).toMatchObject({ level: 'warn', module: 'runner', runId: 'R9' });
  });

  it('filters by run id and text, and resumes after an id', async () => {
    const s = await start();
    s.logger.info({ run_id: 'RA' }, 'first of A');
    s.logger.info({ run_id: 'RB' }, 'first of B');
    const firstId = s.logs.lastId() - 1;
    const res = await s.get(`/api/v1/logs/stream?run_id=RA&q=of&after_id=${String(firstId - 1)}`);
    s.logger.info({ run_id: 'RA' }, 'second of A');
    s.logger.info({ run_id: 'RA' }, 'nothing to see');
    expect((await read(res, 2)).map((e) => e.msg)).toEqual(['first of A', 'second of A']);
  });

  it('limits concurrent streams', async () => {
    const s = await start({ max_streams: 1 });
    const a = await s.get('/api/v1/logs/stream');
    expect(a.status).toBe(200);
    expect((await s.get('/api/v1/logs/stream')).status).toBe(503);
    await a.body?.cancel();
  });
});

describe('contracts (docs/contracts)', () => {
  const dir = join(REPO, 'docs', 'contracts');

  it('the committed files are generated from the zod schemas (run `pnpm contracts`)', () => {
    for (const [name, text] of generateContractFiles())
      expect(readFileSync(join(dir, name), 'utf8'), name).toBe(text);
  });

  it('the contracts README names the current contract version and every schema file', () => {
    const readme = readFileSync(join(dir, 'README.md'), 'utf8');
    expect(readme).toContain(`Contract version: **${CONTRACT_VERSION}**`);
    for (const name of Object.keys(CONTRACTS))
      expect(readme, name).toContain(`${name}.schema.json`);
  });

  it('real responses match the published schemas', async () => {
    const s = await start({ rate_limit_per_minute: 1000 });
    s.activityLog.append({
      category: 'result',
      type: 'reply_sent',
      lane: 'discord:ch:300',
      runId: 'R1',
      text: '📝 reply sent',
      link: null,
    });
    s.logger.warn({ run_id: 'R1', lane: 'discord:ch:300' }, 'something');
    const ajv = contractValidator();
    const openapi = JSON.parse(readFileSync(join(dir, 'openapi.json'), 'utf8')) as {
      paths: Record<
        string,
        { get: { responses: Record<string, { content: Record<string, { schema: object }> }> } }
      >;
    };
    const file = (name: keyof typeof CONTRACTS): object =>
      JSON.parse(readFileSync(join(dir, `${name}.schema.json`), 'utf8')) as object;
    const itemContract: Record<string, keyof typeof CONTRACTS> = {
      '/api/v1/turns': 'turn-summary',
      '/api/v1/logs': 'log-event',
      '/api/v1/activity-log': 'activity-log-entry',
      '/api/v1/reminders': 'reminder',
      '/api/v1/jobs': 'job',
      '/api/v1/memories': 'memory-item',
      '/api/v1/people': 'person-summary',
    };
    const bodyContract: Record<string, keyof typeof CONTRACTS> = {
      '/api/v1/runs/{id}': 'run-detail',
      '/api/v1/runs/{id}/trace': 'trace',
      '/api/v1/messages/{id}/run': 'message-run',
      '/api/v1/costs': 'cost-summary',
      '/api/v1/status': 'status',
      '/api/v1/persona': 'persona',
      '/api/v1/backup': 'backup-status',
      '/api/v1/config': 'config-view',
      '/api/v1/merges': 'merge-list',
      '/api/v1/mind/graph': 'mind-graph',
      '/api/v1/mind/nodes/{id}': 'mind-node-detail',
      '/api/v1/memories/{id}': 'memory-detail',
      '/api/v1/people/{id}': 'person-detail',
      '/api/v1/search': 'search-result',
      '/api/v1/turns/stats': 'turn-stats',
      '/api/v1/activity-log/stats': 'activity-log-stats',
      '/api/v1/productions/{id}': 'production-detail',
      '/api/v1/content': 'content-list',
      '/api/v1/content/{id}': 'content-detail',
      '/api/v1/talk-sessions': 'talk-sessions',
    };
    const production = unwrap(
      createProductionRepository(s.db, {
        clock: s.clock,
        ids: createIdGenerator({ clock: s.clock }),
      }).create({
        projectId: 'N1',
        title: 'Tide pools',
        pitch: 'p',
        origin: {},
      }),
    ).id;
    // A post in review with a version and its checks, and the production's video item.
    const contentRepo = createContentRepository(s.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    });
    const content = unwrap(
      contentRepo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Low tide',
          pitch: 'Why low tide is a daily miracle',
          status: 'drafting',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    ).id;
    const v = unwrap(
      contentRepo.addVersion(
        content,
        { posts: [{ text: 'Low tide!' }] },
        PUBLIC,
        createTaint(PUBLIC),
      ),
    ).version;
    contentRepo.setChecks(v.id, {
      filter: { ok: true, hits: [], unchecked: false },
      privateGuard: { ok: true },
      length: { ok: true, max: 280 },
    });
    for (const r of ROUTES) {
      // The live tails are SSE, the exports gzip downloads, and the analysis needs a range
      // and its settings (their own tests).
      if (
        r.id === 'streamLogs' ||
        r.id === 'streamMind' ||
        r.id === 'getExport' ||
        r.id === 'getMindExport' ||
        r.id === 'getRunExport' ||
        r.id === 'getAnalysis' ||
        r.id === 'streamLive' ||
        r.id === 'getAnalysisBundle' ||
        r.id === 'getContentImage' ||
        r.path.startsWith('/api/v1/talk/')
      )
        continue;
      const path =
        r.path === '/api/v1/runs/{id}/trace'
          ? '/api/v1/runs/R2/trace'
          : r.path === '/api/v1/content/{id}'
            ? `/api/v1/content/${content}`
            : concrete(r.path).replace('/productions/{id}', `/productions/${production}`);
      const res = await s.get(path);
      expect(res.status, path).toBe(200);
      const body = (await res.json()) as { items?: unknown[] };
      const whole =
        openapi.paths[r.path]?.get.responses['200']?.content['application/json']?.schema;
      expect(ajv.validate(whole ?? false, body), `${path} vs openapi: ${ajv.errorsText()}`).toBe(
        true,
      );
      const item = itemContract[r.path];
      if (item) {
        expect(body.items?.length, `${path} has items`).toBeGreaterThan(0);
        const v = ajv.compile(file(item));
        for (const it of body.items ?? [])
          expect(v(it), `${path} item: ${ajv.errorsText(v.errors)}`).toBe(true);
      }
      const whole2 = bodyContract[r.path];
      if (whole2) {
        const v = ajv.compile(file(whole2));
        expect(v(body), `${path}: ${ajv.errorsText(v.errors)}`).toBe(true);
      }
    }
    const err = await s.get('/api/v1/turns?bogus=1');
    expect(ajv.validate(file('error'), await err.json())).toBe(true);
  });
});

describe('GET /api/v1/persona (the web editor reads through the daemon)', () => {
  it('returns the editable files with hashes; base covers every regular persona file; symlinks and odd files are skipped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yuki-persona-api-'));
    writeFileSync(join(dir, 'voice.md'), 'Short sentences.\n');
    writeFileSync(join(dir, 'big.md'), 'x'.repeat(300 * 1024));
    writeFileSync(join(dir, 'latin1.md'), Buffer.from([0xff, 0xfe, 0x41]));
    writeFileSync(join(dir, 'notes.txt'), 'not a persona name');
    symlinkSync('/etc/passwd', join(dir, 'link.md'));
    const s = await startApi({}, { personaDir: dir });
    try {
      const res = await s.get('/api/v1/persona');
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        files: { name: string; sha256: string; bytes: number }[];
        base: Record<string, string>;
        skipped: { name: string; reason: string }[];
      };
      const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
      expect(body.files.map((f) => f.name)).toEqual(['voice.md']);
      expect(body.files[0]).toMatchObject({ sha256: sha('Short sentences.\n'), bytes: 17 });
      expect(Object.keys(body.base).sort()).toEqual(['big.md', 'latin1.md', 'voice.md']);
      expect(body.base['big.md']).toBe(sha('x'.repeat(300 * 1024)));
      expect(body.skipped).toEqual(
        expect.arrayContaining([
          { name: 'big.md', reason: 'too_large' },
          { name: 'latin1.md', reason: 'not_utf8' },
          { name: 'link.md', reason: 'symlink' },
        ]),
      );
      expect(JSON.stringify(body)).not.toContain('root:x:0:0');
    } finally {
      await s.api.stop();
    }
    const missing = await startApi({}, { personaDir: join(dir, 'nope') });
    try {
      const r = await missing.get('/api/v1/persona');
      expect(r.status).toBe(503);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('unavailable');
      expect((await missing.get('/api/v1/persona', {}, null)).status).toBe(401);
    } finally {
      await missing.api.stop();
    }
  });
});

describe('GET /api/v1/config', () => {
  it('shows the file, its hash, the meaning of keys and which variables are set, never a value', async () => {
    const t = await start();
    {
      const r = await t.get('/api/v1/config');
      expect(r.status).toBe(200);
      const body = (await r.json()) as {
        text: string;
        base: string;
        problems: string[];
        readOnly: string[];
        descriptions: Record<string, string>;
        env: { key: string; name: string; set: boolean }[];
      };
      expect(body.text).toContain('timezone:');
      expect(body.base).toMatch(/^[0-9a-f]{64}$/);
      expect(body.problems).toEqual([]);
      expect(body.readOnly).toContain('*_env');
      expect(body.descriptions['mind.tick_minutes']).toBeDefined();
      expect(body.env).toContainEqual({
        key: 'observability.api.token_env',
        name: 'YUKI_API_TOKEN',
        set: true,
      });
      expect(JSON.stringify(body)).not.toContain('set-but-never-shown');
    }
  });
});

describe('GET /api/v1/merges', () => {
  it('lists open proposals with both entries by default; all of them with status=all', async () => {
    const t = await start();
    const open = (await (await t.get('/api/v1/merges')).json()) as {
      items: {
        id: string;
        target: { content: string } | null;
        source: { content: string } | null;
      }[];
    };
    expect(open.items.map((i) => i.id)).toEqual(['MP1']);
    expect(open.items[0]?.target?.content).toBe('Morgan plays bass in a band.');
    expect(open.items[0]?.source?.content).toBe('What does Morgan rehearse?');
    const all = (await (await t.get('/api/v1/merges?status=all')).json()) as {
      items: { id: string; source: unknown }[];
    };
    expect(all.items.map((i) => i.id)).toEqual(['MP1', 'MP2']);
    expect(all.items[1]?.source).toBeNull();
    expect((await t.get('/api/v1/merges?status=nope')).status).toBe(400);
  });
});

describe('GET /api/v1/mind/timeline and /ideas', () => {
  it('lists the major changes with their why, and her video ideas open first', async () => {
    const t = await start();
    const mind = createMindRepository(t.db, {
      clock: t.clock,
      ids: createIdGenerator({ clock: t.clock }),
    });
    const taint = createTaint({ kind: 'public' });
    const p = unwrap(
      mind.createNode(
        {
          type: 'project',
          title: 'Tide pool guide',
          body: 'a short guide',
          status: 'active',
          data: {
            goal: 'a short guide',
            notes: [{ at: '2026-12-12T10:00:00.000Z', text: 'ten creatures' }],
          },
          origin: 'own_thought',
          timeline: 'started a project: Tide pool guide',
        },
        taint,
      ),
    ).id;
    unwrap(
      mind.updateNode(
        p,
        {
          data: {
            goal: 'a short guide',
            notes: [],
            video: {
              status: 'proposed',
              pitch: 'Ten weird tide pool creatures.',
              proposedAt: '2026-12-12T11:00:00.000Z',
            },
          },
        },
        { kind: 'public' },
        taint,
        {
          event: 'video_idea',
          reason: 'Ten weird tide pool creatures.',
          timeline: 'video idea: Ten weird tide pool creatures.',
        },
      ),
    );
    const timeline = (await (await t.get('/api/v1/mind/timeline')).json()) as {
      items: { kind: string; what: string; nodeTitle: string | null }[];
    };
    expect(timeline.items.map((i) => [i.kind, i.what])).toEqual([
      ['video_idea', 'video idea: Ten weird tide pool creatures.'],
      ['created', 'started a project: Tide pool guide'],
      // Research outcomes belong on the timeline too (one is seeded).
      ['research', 'research: done · Why do cats purr?'],
    ]);
    const ideas = (await (await t.get('/api/v1/mind/ideas')).json()) as {
      items: { nodeId: string; status: string; pitch: string }[];
    };
    expect(ideas.items).toMatchObject([
      { nodeId: p, status: 'proposed', pitch: 'Ten weird tide pool creatures.' },
    ]);
  });
});

describe('GET /api/v1/productions', () => {
  it('lists productions with cost and the format mix, and one with its revisions and events', async () => {
    const t = await start();
    const repo = createProductionRepository(t.db, {
      clock: t.clock,
      ids: createIdGenerator({ clock: t.clock }),
    });
    const p = unwrap(
      repo.create({
        projectId: 'N1',
        title: 'Tide pools',
        pitch: 'Ten weird creatures.',
        origin: { node: 'N1' },
      }),
    );
    unwrap(repo.move(p.id, 'researching', { actor: 'system' }));
    unwrap(
      repo.move(
        p.id,
        'scripting',
        { actor: 'yuki' },
        { sources: [{ id: 'S1', url: 'https://example.org', title: 'Ex', note: 'n' }] },
      ),
    );
    repo.addRevision(
      p.id,
      {
        workingTitle: 'Tide pools',
        format: 'Field notes',
        coreIdea: 'c',
        takeaway: 't',
        lines: [{ text: 'Anemones sting.', mark: 'fact', sources: ['S1'] }],
        scenes: [{ lines: [0], performance: 'curious', visual: 'character', assets: [] }],
        onScreenText: [],
        captions: '',
        sources: [{ id: 'S1', url: 'https://example.org', title: 'Ex', note: 'n' }],
        reviewNotes: '',
      },
      'R1',
    );
    const list = (await (await t.get('/api/v1/productions')).json()) as {
      items: { id: string; state: string; format: string | null }[];
      formatMix: Record<string, number>;
    };
    expect(list.items).toMatchObject([{ id: p.id, state: 'scripting', format: 'Field notes' }]);
    expect(list.formatMix).toEqual({ 'Field notes': 1 });
    const res = await t.get(`/api/v1/productions/${p.id}`);
    expect(res.status).toBe(200);
    const d = (await res.json()) as {
      revisions: { package: { lines: unknown[] } }[];
      events: { to: string }[];
    };
    expect(d.revisions[0]?.package.lines).toHaveLength(1);
    expect(d.events.map((e) => e.to)).toEqual(['idea_accepted', 'researching', 'scripting']);
    expect((await t.get('/api/v1/productions/NOPE')).status).toBe(404);
  });
});
