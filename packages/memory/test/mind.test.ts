import { copyFileSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  PUBLIC,
  createMemoryRepository,
  createMindRepository,
  createPersonaEpochRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '../src/index.js';

const MORGAN = 'discord:1';

function setup() {
  const clock = createFakeClock('2026-12-20T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  return { clock, db, mind };
}

describe('mind store', () => {
  it('keeps every change as an event with the previous values', () => {
    const { mind, db, clock } = setup();
    const { id } = unwrap(
      mind.createNode(
        {
          type: 'curiosity',
          title: 'Why do cats purr?',
          status: 'open',
          score: 0.4,
          origin: 'own_thought',
        },
        createTaint(PUBLIC),
      ),
    );
    clock.advance(60_000);
    unwrap(
      mind.updateNode(id, { score: 1.7 }, PUBLIC, createTaint(PUBLIC), { reason: 'surprised' }),
    );
    unwrap(mind.updateNode(id, { status: 'answered', score: 0.1 }, PUBLIC, createTaint(PUBLIC)));
    expect(mind.get(id, PUBLIC)).toMatchObject({ status: 'answered', score: 0.1 });
    const events = db
      .prepare<[string], { type: string; data_json: string }>(
        'SELECT type, data_json FROM mind_events WHERE node_id = ? ORDER BY id',
      )
      .all(id)
      .map((e) => ({ type: e.type, data: JSON.parse(e.data_json) as Record<string, unknown> }));
    expect(events).toEqual([
      {
        type: 'created',
        data: { type: 'curiosity', title: 'Why do cats purr?', status: 'open', score: 0.4 },
      },
      // The score is clamped to 1.
      { type: 'score', data: { score: 1, prev: { score: 0.4 }, reason: 'surprised' } },
      {
        type: 'updated',
        data: { status: 'answered', score: 0.1, prev: { status: 'open', score: 1 } },
      },
    ]);
  });

  it('reads through the audience; a private run makes private nodes and an update never loosens a label', () => {
    const { mind } = setup();
    const morgan = privateTo(MORGAN);
    const { id } = unwrap(
      mind.createNode(
        {
          type: 'curiosity',
          title: 'Morgan exam system',
          status: 'open',
          origin: 'conversation',
          personId: MORGAN,
        },
        createTaint(morgan),
      ),
    );
    expect(mind.get(id, PUBLIC)).toBeUndefined();
    expect(mind.list(PUBLIC)).toEqual([]);
    expect(mind.list(morgan).map((n) => n.id)).toEqual([id]);
    const pub = unwrap(
      mind.createNode(
        { type: 'curiosity', title: 'Tides', status: 'open', origin: 'reading' },
        createTaint(PUBLIC),
      ),
    ).id;
    // A private run touching a public node makes it private.
    unwrap(mind.updateNode(pub, { score: 0.7 }, morgan, createTaint(morgan)));
    expect(mind.get(pub, PUBLIC)).toBeUndefined();
    expect(mind.updateNode(id, { score: 0.9 }, PUBLIC, createTaint(PUBLIC)).ok).toBe(false);
  });

  it('links are idempotent and as strict as their stricter end; thoughts are audience-scoped', () => {
    const { mind, clock } = setup();
    const a = unwrap(
      mind.createNode(
        { type: 'curiosity', title: 'a', status: 'open', origin: 'reading' },
        createTaint(PUBLIC),
      ),
    ).id;
    const b = unwrap(
      mind.createNode(
        { type: 'curiosity', title: 'b', status: 'open', origin: 'conversation' },
        createTaint(privateTo(MORGAN)),
      ),
    ).id;
    mind.link(b, a, 'spawned_from', createTaint(PUBLIC));
    mind.link(b, a, 'spawned_from', createTaint(PUBLIC));
    expect(mind.edgesOf([a], PUBLIC)).toEqual([]);
    expect(mind.edgesOf([a], privateTo(MORGAN))).toMatchObject([{ fromId: b, toId: a, uses: 1 }]);
    unwrap(mind.addThought({ text: 'public musing', nodeIds: [a] }, createTaint(PUBLIC)));
    clock.advance(1000);
    unwrap(mind.addThought({ text: 'about Morgan', nodeIds: [b] }, createTaint(privateTo(MORGAN))));
    expect(mind.recentThoughts(PUBLIC, 5).map((t) => t.text)).toEqual(['public musing']);
    expect(mind.recentThoughts(privateTo(MORGAN), 5).map((t) => t.text)).toEqual([
      'about Morgan',
      'public musing',
    ]);
    clock.advance(86_400_000);
    expect(mind.pruneThoughts(clock.nowMs() - 3_600_000)).toBe(2);
  });
});

describe('content nodes in the mind', () => {
  it('an owner undo refuses events of a content item; other nodes still undo', () => {
    const { mind, db } = setup();
    const { id } = unwrap(
      mind.createNode(
        { type: 'content', title: 'A post', status: 'idea', origin: 'owner' },
        createTaint(PUBLIC),
      ),
    );
    unwrap(mind.updateNode(id, { status: 'drafting' }, PUBLIC, createTaint(PUBLIC)));
    const events = db
      .prepare<[string], { id: number }>('SELECT id FROM mind_events WHERE node_id = ? ORDER BY id')
      .all(id);
    for (const e of events) {
      const r = mind.revertEvent(e.id);
      expect(r.ok ? 'ok' : r.error.code).toBe('not_revertible');
    }
    expect(mind.get(id, PUBLIC)?.status).toBe('drafting');
  });

  it('a new persona epoch archives her mind but leaves content items alone', () => {
    const { mind, db, clock } = setup();
    const content = unwrap(
      mind.createNode(
        { type: 'content', title: 'A post', status: 'review', origin: 'owner' },
        createTaint(PUBLIC),
      ),
    ).id;
    const thought = unwrap(
      mind.createNode(
        { type: 'curiosity', title: 'Why?', status: 'open', origin: 'own_thought' },
        createTaint(PUBLIC),
      ),
    ).id;
    const builtin = unwrap(
      mind.createNode(
        { type: 'habit', title: 'reflect', status: 'active', origin: 'builtin' },
        createTaint(PUBLIC),
      ),
    ).id;
    const ownHabit = unwrap(
      mind.createNode(
        { type: 'habit', title: 'sketch', status: 'active', origin: 'own_thought' },
        createTaint(PUBLIC),
      ),
    ).id;
    createPersonaEpochRepository(db, { clock, ids: createIdGenerator({ clock }) }).start({
      name: 'Next',
      notesArchive: null,
    });
    expect(mind.get(content, PUBLIC)?.status).toBe('review');
    expect(mind.get(thought, PUBLIC)?.status).toBe('archived');
    // A built-in habit is the core's routine, not the old persona's: it stays.
    expect(mind.get(builtin, PUBLIC)?.status).toBe('active');
    expect(mind.get(ownHabit, PUBLIC)?.status).toBe('archived');
  });

  it('an unknown node type or edge kind is refused by the code (the table takes any text)', () => {
    const { mind } = setup();
    expect(() =>
      mind.createNode(
        { type: 'bogus' as 'note', title: 't', status: 'open', origin: 'owner' },
        createTaint(PUBLIC),
      ),
    ).toThrow();
    expect(() => mind.link('a', 'b', 'bogus' as 'related_to', createTaint(PUBLIC))).toThrow();
  });
});

describe('migration 0016', () => {
  it('moves her own open curiosities into curiosity nodes once and archives the memories', () => {
    const clock = createFakeClock('2026-12-20T10:00:00.000Z');
    const dir = mkdtempSync(join(tmpdir(), 'yuki-mind-'));
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR).filter(
      (f) => f.endsWith('.sql') && f < '0016',
    ))
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock, dir }));
    const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const own = unwrap(
      memories.write(
        { kind: 'curiosity', content: 'How do tide pools form?' },
        createTaint(PUBLIC),
      ),
    ).id;
    const person = unwrap(
      memories.write(
        { kind: 'curiosity', personId: MORGAN, content: 'Ask Morgan how the gig went.' },
        createTaint(privateTo(MORGAN)),
      ),
    ).id;
    copyFileSync(join(DEFAULT_MIGRATIONS_DIR, '0016_mind.sql'), join(dir, '0016_mind.sql'));
    expect(unwrap(migrate(db, { clock, dir }))).toEqual([16]);
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    expect(mind.list(PUBLIC)).toMatchObject([
      {
        id: own,
        type: 'curiosity',
        status: 'open',
        score: 0.5,
        origin: 'migrated',
        body: 'How do tide pools form?',
      },
    ]);
    expect(memories.get(own, PUBLIC)?.status).toBe('archived');
    // A person's question to ask stays in the Person layer.
    expect(memories.get(person, privateTo(MORGAN))?.status).toBe('open');
  });
});
