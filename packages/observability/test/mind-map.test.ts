import { createFakeClock, unwrap } from '@yuki/kernel';
import { PUBLIC, migrate, openDatabase, privateTo, type Db } from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import { mindMapSchema } from '../src/index.js';
import {
  FINDING_TOPIC_MIN,
  MAP_LABEL_CHARS,
  MAX_ISLANDS,
  mindMap,
  shortLabel,
} from '../src/mind-map.js';
import { OWNER, startApi } from './helpers.js';

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const TZ = 'Europe/Budapest';
const pub = JSON.stringify(PUBLIC);
const priv = JSON.stringify(privateTo(OWNER));
const MORGAN = 'discord:360000000000000002';

function db(): Db {
  const d = openDatabase(':memory:');
  unwrap(migrate(d, { clock: createFakeClock() }));
  return d;
}

let seq = 0;
function node(
  d: Db,
  n: {
    id?: string;
    type: string;
    title: string;
    body?: string;
    status?: string;
    phase?: string;
    vis?: string;
    data?: Record<string, unknown>;
    at?: string;
    people?: { person: string; role: string }[];
    dueAt?: string;
  },
): string {
  const id = n.id ?? `N${String(++seq).padStart(5, '0')}`;
  const at = n.at ?? '2026-12-31T10:00:00.000Z';
  d.prepare(
    `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id,
       created_at, updated_at, last_touched_at, phase, due_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'own_thought', NULL, NULL, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    n.type,
    n.title,
    n.body ?? '',
    n.status ?? 'open',
    JSON.stringify(n.data ?? {}),
    n.vis ?? pub,
    at,
    at,
    at,
    n.phase ?? 'active',
    n.dueAt ?? null,
  );
  for (const p of n.people ?? [])
    d.prepare(
      'INSERT INTO mind_node_people (node_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
    ).run(id, p.person, p.role, at);
  return id;
}

function edge(d: Db, from: string, to: string, kind = 'spawned_from'): void {
  d.prepare(
    `INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
     VALUES (?, ?, ?, ?, 0, ?, '2026-12-31T10:00:00.000Z', '2026-12-31T10:00:00.000Z')`,
  ).run(`E${String(++seq)}`, from, to, kind, pub);
}

function vector(d: Db, nodeId: string, v: number[]): void {
  const f = new Float32Array(v);
  d.prepare(
    `INSERT INTO mind_node_vectors (node_id, model, dims, vector, content_hash, updated_ms)
     VALUES (?, 'test-embed', ?, ?, 'h', 0)`,
  ).run(nodeId, f.length, Buffer.from(f.buffer));
}

/** A topic: a root question and follow-ups that grew from it. */
function topic(d: Db, root: string, follow: string[], at?: string): string[] {
  const r = node(d, { type: 'curiosity', title: root, ...(at ? { at } : {}) });
  const ids = [r];
  for (const q of follow) {
    const id = node(d, { type: 'curiosity', title: q, data: { topic: r }, ...(at ? { at } : {}) });
    edge(d, id, r);
    ids.push(id);
  }
  return ids;
}

const build = (d: Db, audience?: ReturnType<typeof privateTo>) =>
  mindMap(d, { nowMs: NOW, timezone: TZ, ownerId: OWNER, audience, nowNodeId: null });

describe('the Mind page map', () => {
  it('keeps what she knows about the owner apart: never in islands, loose or found out', () => {
    const d = db();
    const [root] = topic(d, 'Why do people nap?', ['Do naps help memory?', 'How long is a nap?']);
    const fact = node(d, {
      type: 'fact',
      title: 'Morgan-owner likes long naps',
      people: [{ person: OWNER, role: 'about' }],
    });
    if (root !== undefined) edge(d, fact, root, 'related_to');
    const m = build(d);
    expect(mindMapSchema.parse(m)).toBeTruthy();
    expect(m.aboutYou.nodeIds).toEqual([fact]);
    expect(m.islands.flatMap((i) => i.nodeIds)).not.toContain(fact);
    expect(m.loose.nodeIds).not.toContain(fact);
    expect(m.foundOut.map((f) => f.nodeId)).not.toContain(fact);
  });

  it('an island needs 3 nodes; smaller topics are not islands and their findings are loose', () => {
    const d = db();
    topic(d, 'Why is ice slippery?', ['Does pressure melt ice?', 'Is it a water layer?']);
    const small = topic(d, 'Do octopus arms get bored?', []);
    const finding = node(d, { type: 'fact', title: 'Octopus arms have neurons' });
    if (small[0] !== undefined) edge(d, finding, small[0], 'answered_by');
    const m = build(d);
    expect(m.islands).toHaveLength(1);
    expect(m.islands[0]?.label).toBe('Why is ice slippery?');
    expect(m.loose.nodeIds).toContain(finding);
    expect(m.nodes.find((n) => n.id === small[0])).toBeUndefined();
  });

  it('shows at most 14 islands, the busiest first', () => {
    const d = db();
    for (let i = 0; i < MAX_ISLANDS + 3; i++)
      topic(
        d,
        `Question number ${String(i)} about topic ${String(i)}?`,
        [`Follow one ${String(i)}?`, `Follow two ${String(i)}?`],
        i < 3 ? '2026-12-01T10:00:00.000Z' : undefined,
      );
    const m = build(d);
    expect(m.islands).toHaveLength(MAX_ISLANDS);
    // The three quiet topics (touched a month ago) are the ones left out.
    expect(m.islands.map((i) => i.label).join(' ')).not.toMatch(/topic [012]\?/);
  });

  it('puts a finding no question links to into the nearest topic only when clearly similar', () => {
    const d = db();
    const ice = topic(d, 'Why is ice slippery?', ['Does pressure melt ice?', 'A water layer?']);
    const sleep = topic(d, 'Why do humans sleep?', ['Do naps help?', 'Why dream?']);
    for (const id of ice) vector(d, id, [1, 0, 0]);
    for (const id of sleep) vector(d, id, [0, 1, 0]);
    const near = node(d, { type: 'fact', title: 'Ice has a liquid-like surface' });
    vector(d, near, [0.95, 0.05, 0]);
    const vague = node(d, { type: 'fact', title: 'Something in between' });
    vector(d, vague, [0.5, 0.5, 0.7]);
    const m = build(d);
    const n = m.nodes.find((x) => x.id === near);
    expect(n?.islandId).toBe(ice[0]);
    expect(n?.computedTopic).toBe(true);
    expect(m.loose.nodeIds).toContain(vague);
    expect(m.nodes.find((x) => x.id === vague)?.computedTopic).toBe(false);
    expect(FINDING_TOPIC_MIN).toBeGreaterThan(0.5);
  });

  it('folds a question asked 35 times into one node with its count, and calls it stuck', () => {
    const d = db();
    const root = node(d, { type: 'curiosity', title: 'Why do people polish failure states?' });
    let prev = root;
    const day = Date.parse('2026-12-30T08:00:00.000Z');
    for (let i = 0; i < 35; i++) {
      const id = node(d, {
        type: 'curiosity',
        title: `Do friendly error pages help users return${i % 2 === 0 ? '' : ' after an outage'}?`,
        status: i === 34 ? 'open' : 'dropped',
        phase: i === 34 ? 'active' : 'closed',
        data: { topic: root },
        at: new Date(day + i * 3_600_000).toISOString(),
      });
      edge(d, id, prev);
      prev = id;
    }
    const found = node(d, { type: 'fact', title: 'Jokes annoy by the third visit' });
    edge(d, found, root, 'answered_by');
    const m = build(d);
    const looped = m.nodes.filter((n) => n.loop !== null);
    expect(looped).toHaveLength(1);
    expect(looped[0]?.loop?.count).toBe(35);
    expect(m.nodes.filter((n) => n.kind === 'question')).toHaveLength(2);
    expect(m.islands[0]?.flags.rewordings).toBe(35);
    expect(m.islands[0]?.flags.stuck).toBe(true);
    expect(m.stuck.find((s) => s.kind === 'loop')?.reason).toBe('asked 35 times');
  });

  it('keeps a question asked only a few times as separate nodes (the badge starts at 5)', () => {
    const d = db();
    const ids = topic(d, 'Why is ice slippery?', [
      'Does pressure melt ice?',
      'Is it a water layer?',
    ]);
    const m = build(d);
    expect(m.nodes.filter((n) => n.loop !== null)).toEqual([]);
    expect(m.islands[0]?.nodeIds.sort()).toEqual([...ids].sort());
  });

  it('labels are at most 32 characters, never the body, and drop fixed openings', () => {
    const d = db();
    const long = node(d, {
      type: 'fact',
      title: 'What I read contradicted what I thought: now a friendlier error page probably helps',
      body: 'A very long body that must never be a label on the map at all',
    });
    const m = build(d);
    const n = m.nodes.find((x) => x.id === long);
    expect(n?.label.length).toBeLessThanOrEqual(MAP_LABEL_CHARS);
    expect(n?.label.startsWith('A friendlier error page')).toBe(true);
    expect(n?.label).not.toMatch(/body/);
    expect(shortLabel('Who they are to me: my owner and first human')).toBe(
      'My owner and first human',
    );
    expect(shortLabel('"Naps help memory"')).toBe('Naps help memory');
    for (const x of m.nodes) expect(x.label.length).toBeLessThanOrEqual(MAP_LABEL_CHARS);
  });

  it('counts only open promises as stuck, with a reason', () => {
    const d = db();
    const old = '2026-12-25T10:00:00.000Z';
    const open = node(d, { type: 'commitment', title: 'Send Morgan the storm article', at: old });
    node(d, {
      type: 'commitment',
      title: 'An old finished promise',
      status: 'fulfilled',
      phase: 'done',
      at: old,
    });
    node(d, { type: 'commitment', title: 'A fresh promise' });
    const m = build(d);
    expect(m.stuck.map((s) => s.nodeId)).toEqual([open]);
    expect(m.stuck[0]?.reason).toBe('no progress for 6 days');
    expect(m.nodes.some((n) => n.id === open)).toBe(true);
  });

  it('found out lists findings of today and yesterday, newest first, with her words', () => {
    const d = db();
    const q = node(d, { type: 'curiosity', title: 'Why do we sleep in two halves?' });
    const f1 = node(d, {
      type: 'fact',
      title: 'People slept in two halves',
      at: '2026-12-31T09:00:00.000Z',
    });
    const f2 = node(d, {
      type: 'fact',
      title: 'Candles were expensive',
      at: '2026-12-30T09:00:00.000Z',
    });
    node(d, { type: 'fact', title: 'An old finding', at: '2026-12-20T09:00:00.000Z' });
    edge(d, f1, q, 'answered_by');
    d.prepare(
      `INSERT INTO thoughts (id, ts, ts_ms, text, mood, node_ids_json, run_id, visibility_json)
       VALUES ('T1', '2026-12-31T09:05:00.000Z', ?, 'two sleeps. humans are strange.', NULL, ?, NULL, ?)`,
    ).run(Date.parse('2026-12-31T09:05:00.000Z'), JSON.stringify([f1]), pub);
    const m = build(d);
    expect(m.foundOut.map((f) => f.nodeId)).toEqual([f1, f2]);
    expect(m.foundOut[0]?.said).toBe('two sleeps. humans are strange.');
    expect(m.foundOut[0]?.fromNodeId).toBe(q);
  });

  it('shows a private node only to its audience', () => {
    const d = db();
    const secret = node(d, { type: 'fact', title: 'A private finding', vis: priv });
    const open = node(d, { type: 'fact', title: 'A public finding' });
    const forMorgan = build(d, privateTo(MORGAN));
    expect(forMorgan.nodes.map((n) => n.id)).toEqual([open]);
    const owner = build(d);
    expect(owner.nodes.find((n) => n.id === secret)?.private).toBe(true);
  });

  it('leaves out people, episodes, situations and her built-in habits', () => {
    const d = db();
    node(d, { type: 'person', title: 'Morgan' });
    node(d, { type: 'episode', title: 'Something happened' });
    node(d, { type: 'situation', title: 'Juno is busy' });
    node(d, { type: 'habit', title: 'reflect', data: { builtin: 'reflect' } });
    const own = node(d, { type: 'habit', title: 'One small animal a day' });
    const m = build(d);
    expect(m.nodes.map((n) => n.id)).not.toContain(own); // not in an island, not a finding
    expect(m.nodes).toEqual([]);
  });
});

describe('the map at real size', () => {
  it('answers quickly for 1500 nodes with vectors', () => {
    const d = db();
    const insert = d.transaction(() => {
      for (let t = 0; t < 40; t++) {
        const ids = topic(d, `Topic question ${String(t)} about thing ${String(t)}?`, [
          `Follow up ${String(t)} one?`,
          `Follow up ${String(t)} two?`,
          `Follow up ${String(t)} three?`,
        ]);
        for (const id of ids) vector(d, id, [t % 7, t % 5, t % 3, 1]);
      }
      for (let i = 0; i < 1340; i++) {
        const id = node(d, { type: i % 3 === 0 ? 'note' : 'fact', title: `Finding ${String(i)}` });
        vector(d, id, [i % 7, i % 5, i % 3, 1]);
      }
    });
    insert();
    const started = performance.now();
    const m = build(d);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(m.islands.length).toBeLessThanOrEqual(MAX_ISLANDS);
  });
});

describe('GET /api/v1/mind/map', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  it('answers a schema-valid map', async () => {
    const s = await startApi({ rate_limit_per_minute: 10_000 });
    stop = () => s.api.stop();
    const res = await s.get('/api/v1/mind/map');
    expect(res.status).toBe(200);
    expect(mindMapSchema.safeParse(await res.json()).success).toBe(true);
  });
});
