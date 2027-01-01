import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  canSee,
  createMemoryRepository,
  createMindStore,
  createPersonRepository,
  createPromiseStateRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
  type Audience,
  type MemoryKind,
} from '../src/index.js';
import { MORGAN, TAYLOR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const MOVED: MemoryKind[] = [
  'promise',
  'thread',
  'person_fact',
  'curiosity',
  'note',
  'self',
  'person_page',
];
const A = privateTo(MORGAN);
const B = privateTo(TAYLOR);
const AB = privateTo(MORGAN, TAYLOR);
const AUDIENCES: [string, Audience][] = [
  ['public', PUBLIC],
  ['private[A]', A],
  ['private[B]', B],
  ['private[A,B]', AB],
];

/** A database as it was before the mind took over, filled with every kind of old row. */
function fixture() {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const dir = mkdtempSync(join(tmpdir(), 'yuki-mind-'));
  dirs.push(dir);
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR))
    if (f.endsWith('.sql') && Number(f.slice(0, 4)) <= 28)
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock, dir }));
  const persons = createPersonRepository(db, { clock });
  persons.ensure(MORGAN, 'Morgan');
  persons.ensure(TAYLOR, 'Taylor');
  const memories = createMemoryRepository(db, { clock, ids });
  const states = createPromiseStateRepository(db, { clock });
  const labels: Audience[] = [PUBLIC, A, B, AB];
  let n = 0;
  for (const kind of MOVED)
    for (const label of labels)
      for (const status of ['open', 'done', 'archived'] as const) {
        n++;
        const personId = kind === 'note' || kind === 'self' ? undefined : n % 2 ? MORGAN : TAYLOR;
        const w = unwrap(
          memories.write(
            {
              kind,
              content: `${kind} ${status} #${String(n)} — “quoted” text`,
              ...(personId !== undefined ? { personId } : {}),
              ...(kind === 'thread' ? { endsAt: '2026-12-11T22:00:00.000Z' } : {}),
            },
            createTaint(label),
          ),
        );
        if (status !== 'open') unwrap(memories.update(w.id, { status }, label, createTaint(label)));
        if (kind === 'promise' && status === 'open' && n % 2)
          states.update(w.id, { waitingOnOther: true, dueAt: '2026-12-12T10:00:00.000Z' });
      }
  // Old memory kinds that stay where they are.
  unwrap(memories.write({ kind: 'lesson', content: 'a lesson stays' }, createTaint(PUBLIC)));
  const share = db.prepare(
    `INSERT INTO share_pool (id, person_id, item, why, url, visibility_json, run_id, created_at, expires_at, used_at)
     VALUES (?, ?, ?, 'why', NULL, ?, NULL, '2026-12-10T00:00:00.000Z', ?, ?)`,
  );
  for (const [i, label] of labels.entries()) {
    share.run(
      `s_live_${String(i)}`,
      MORGAN,
      `share live ${String(i)}`,
      JSON.stringify(label),
      '2099-01-01T00:00:00.000Z',
      null,
    );
    share.run(
      `s_used_${String(i)}`,
      MORGAN,
      `share used ${String(i)}`,
      JSON.stringify(label),
      '2099-01-01T00:00:00.000Z',
      '2026-12-10T10:00:00.000Z',
    );
    share.run(
      `s_gone_${String(i)}`,
      MORGAN,
      `share expired ${String(i)}`,
      JSON.stringify(label),
      '2000-01-01T00:00:00.000Z',
      null,
    );
  }
  return { db, clock, ids, memories, dir };
}

type Db = ReturnType<typeof openDatabase>;

/** What each audience may see of the old rows that move. */
function visibleBefore(
  db: Db,
  memories: ReturnType<typeof createMemoryRepository>,
  aud: Audience,
): string[] {
  const texts = memories
    .list(aud, { kinds: MOVED, statuses: ['open', 'done'], limit: 10_000 })
    .map((m) => m.content);
  const shares = db
    .prepare<[], { item: string; visibility_json: string }>(
      `SELECT item, visibility_json FROM share_pool WHERE used_at IS NULL AND expires_at > '2026-12-27'`,
    )
    .all()
    .filter((r) => canSee(JSON.parse(r.visibility_json) as Audience, aud))
    .map((r) => r.item);
  return [...texts, ...shares].sort();
}

describe('the backfill into the mind', () => {
  it('keeps the visible set of every audience exactly', () => {
    const { db, clock, ids, memories } = fixture();
    const before = new Map(AUDIENCES.map(([k, a]) => [k, visibleBefore(db, memories, a)]));
    const oldMemories = db.prepare('SELECT * FROM memories ORDER BY seq').all();
    const oldShares = db.prepare('SELECT * FROM share_pool ORDER BY id').all();
    expect(unwrap(migrate(db, { clock }))).toEqual([
      29, 30, 31, 32, 33, 34, 40, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    ]);
    const mind = createMindStore(db, { clock, ids });
    for (const [k, aud] of AUDIENCES) {
      const after = mind
        .list(aud, { limit: 10_000 })
        .filter((n) => /^(memories|share_pool):/.test(n.legacyRef ?? ''))
        .map((n) => n.body)
        .sort();
      expect(after, k).toEqual(before.get(k));
      expect(after.length, k).toBeGreaterThan(0);
    }
    // Byte-identical labels, one node per old row, the old rows untouched.
    const mismatched = db
      .prepare(
        `SELECT n.id FROM mind_nodes n JOIN memories m ON n.legacy_ref = 'memories:' || m.id
         WHERE n.visibility_json != m.visibility_json OR n.body != m.content OR n.id != m.id`,
      )
      .all();
    expect(mismatched).toEqual([]);
    const shareMismatch = db
      .prepare(
        `SELECT n.id FROM mind_nodes n JOIN share_pool s ON n.legacy_ref = 'share_pool:' || s.id
         WHERE n.visibility_json != s.visibility_json`,
      )
      .all();
    expect(shareMismatch).toEqual([]);
    expect(db.prepare('SELECT * FROM memories ORDER BY seq').all()).toEqual(oldMemories);
    expect(db.prepare('SELECT * FROM share_pool ORDER BY id').all()).toEqual(oldShares);
    const migrated = db
      .prepare<[], { t: string; n: number }>(
        'SELECT legacy_table AS t, count(*) AS n FROM brain_migrated GROUP BY legacy_table ORDER BY t',
      )
      .all();
    expect(migrated).toEqual([
      { t: 'memories', n: MOVED.length * 4 * 2 },
      { t: 'persons', n: 2 },
      { t: 'share_pool', n: 4 },
    ]);
    // Each migrated node has its created event with the same label.
    const noEvent = db
      .prepare(
        `SELECT n.id FROM mind_nodes n WHERE n.id IN (SELECT node_id FROM brain_migrated)
         AND NOT EXISTS (SELECT 1 FROM mind_events e WHERE e.node_id = n.id AND e.type = 'created'
           AND e.visibility_json = n.visibility_json AND json_extract(e.data_json, '$.from') = 'migrated')`,
      )
      .all();
    expect(noEvent).toEqual([]);
  });

  it('maps each old kind to its node type, status and people', () => {
    const { db, clock, ids } = fixture();
    unwrap(migrate(db, { clock }));
    const mind = createMindStore(db, { clock, ids });
    const nodes = mind.list(AB, { limit: 10_000 }).filter((n) => n.legacyRef !== null);
    const byKind = (k: string) => nodes.filter((n) => n.body.startsWith(`${k} `));
    expect(new Set(byKind('promise').map((n) => n.type))).toEqual(new Set(['commitment']));
    expect(new Set(byKind('thread').map((n) => n.type))).toEqual(new Set(['situation']));
    expect(new Set(byKind('person_fact').map((n) => n.type))).toEqual(new Set(['fact']));
    expect(new Set(byKind('person_page').map((n) => n.type))).toEqual(new Set(['impression']));
    expect(new Set(byKind('self').map((n) => n.type))).toEqual(new Set(['note']));
    expect(byKind('self').every((n) => n.data.about === 'self')).toBe(true);
    // Questions about a person are asked in conversation, never researched.
    expect(byKind('curiosity open').every((n) => n.status === 'needs_person')).toBe(true);
    expect(byKind('thread open').every((n) => n.endsAt === '2026-12-11T22:00:00.000Z')).toBe(true);
    const waiting = byKind('promise open').filter((n) => n.status === 'waiting');
    expect(waiting.length).toBeGreaterThan(0);
    expect(
      waiting.every((n) => n.dueAt === '2026-12-12T10:00:00.000Z' && n.phase === 'waiting'),
    ).toBe(true);
    expect(byKind('promise open')[0]?.people?.[0]?.role).toBe('owed_to');
    expect(nodes.find((n) => n.body === 'share live 3')).toMatchObject({
      type: 'deliverable',
      status: 'ready',
      deliveredAt: null,
      people: [{ personId: MORGAN, role: 'audience' }],
    });
    // A person anchor each, public, holding only the id.
    expect(mind.get(`person:${MORGAN}`, PUBLIC)).toMatchObject({
      type: 'person',
      title: MORGAN,
      body: '',
    });
    expect(nodes.some((n) => n.body.startsWith('a lesson'))).toBe(false);
  });
});
