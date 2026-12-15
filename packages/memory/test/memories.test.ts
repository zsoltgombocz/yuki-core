import { describe, expect, it } from 'vitest';
import { PUBLIC, createTaint, privateTo, toFtsQuery } from '../src/index.js';
import { TAYLOR, MORGAN, setupDb } from './helpers.js';

describe('memory writes follow the run taint', () => {
  it('stores the taint, not a looser label', () => {
    const { memories } = setupDb();
    const taint = createTaint(privateTo(MORGAN));
    const r = memories.write(
      { kind: 'person_fact', content: 'likes Hollywood Undead', stricter: PUBLIC },
      taint,
    );
    expect(r.ok && r.value.storedAs).toEqual(privateTo(MORGAN));
  });

  it('can be made stricter', () => {
    const { memories } = setupDb();
    const r = memories.write(
      { kind: 'note', content: 'a thought', stricter: privateTo(MORGAN) },
      createTaint(PUBLIC),
    );
    expect(r.ok && r.value.storedAs).toEqual(privateTo(MORGAN));
  });

  it('refuses a stricter label that empties the audience, and a poisoned taint', () => {
    const { memories } = setupDb();
    const taint = createTaint(privateTo(MORGAN));
    const r1 = memories.write({ kind: 'note', content: 'x', stricter: privateTo(TAYLOR) }, taint);
    expect(r1.ok ? '' : r1.error.code).toBe('taint_empty_intersection');
    taint.join(privateTo(TAYLOR));
    const r2 = memories.write({ kind: 'note', content: 'x' }, taint);
    expect(r2.ok ? '' : r2.error.code).toBe('taint_empty_intersection');
  });

  it('an update by a private run makes a public entry private', () => {
    const { memories } = setupDb();
    const note = memories.write(
      { kind: 'thread', content: 'gold reserve project' },
      createTaint(PUBLIC),
    );
    if (!note.ok) throw new Error('write failed');
    const r = memories.update(
      note.value.id,
      { content: 'gold reserve project: Morgan told me the deadline' },
      privateTo(MORGAN),
      createTaint(privateTo(MORGAN)),
    );
    expect(r.ok && r.value.visibility).toEqual(privateTo(MORGAN));
    expect(memories.get(note.value.id, PUBLIC)).toBeUndefined();
  });

  it('cannot update an entry the audience cannot see', () => {
    const { memories } = setupDb();
    const secret = memories.write(
      { kind: 'person_fact', content: 'x' },
      createTaint(privateTo(MORGAN)),
    );
    if (!secret.ok) throw new Error('write failed');
    const r = memories.update(
      secret.value.id,
      { status: 'done' },
      privateTo(TAYLOR),
      createTaint(privateTo(TAYLOR)),
    );
    expect(r.ok ? '' : r.error.code).toBe('memory_not_found');
  });
});

describe('full-text search', () => {
  function seed() {
    const s = setupDb();
    const w = (
      content: string,
      vis = PUBLIC,
      kind: 'note' | 'person_fact' = 'note',
      title?: string,
    ) => {
      const r = s.memories.write({ kind, content, ...(title ? { title } : {}) }, createTaint(vis));
      if (!r.ok) throw new Error(r.error.message);
      return r.value.id;
    };
    return { ...s, w };
  }

  it('ranks better matches first', () => {
    const { memories, w } = seed();
    const weak = w('I listened to some music today');
    const strong = w(
      'Hollywood Undead released new music; Hollywood Undead tour dates',
      PUBLIC,
      'note',
      'Hollywood Undead',
    );
    const hits = memories.search(PUBLIC, 'hollywood undead music');
    expect(hits.map((h) => h.memory.id)).toEqual([strong, weak]);
    expect(hits[0]!.rank).toBeLessThan(hits[1]!.rank);
  });

  it('uses porter stemming', () => {
    const { memories, w } = seed();
    const id = w('she was reading about exomoons');
    expect(memories.search(PUBLIC, 'reads exomoon').map((h) => h.memory.id)).toEqual([id]);
  });

  it('filters by audience', () => {
    const { memories, w } = seed();
    const pub = w('greenbanana42 is a public word');
    const z = w('my favorite word is greenbanana42', privateTo(MORGAN));
    const j = w('greenbanana42 taylor secret', privateTo(TAYLOR));
    const ids = (aud: Parameters<typeof memories.search>[0]) =>
      memories
        .search(aud, 'greenbanana42')
        .map((h) => h.memory.id)
        .sort();
    expect(ids(PUBLIC)).toEqual([pub]);
    expect(ids(privateTo(MORGAN))).toEqual([pub, z].sort());
    expect(ids(privateTo(TAYLOR))).toEqual([pub, j].sort());
    expect(ids(privateTo(MORGAN, TAYLOR))).toEqual([pub]);
  });

  it('never returns deleted entries, through any read', () => {
    const { memories, w } = seed();
    const id = w('forget me please');
    expect(memories.softDelete(id)).toBe(true);
    expect(memories.softDelete(id)).toBe(false);
    expect(memories.search(PUBLIC, 'forget')).toEqual([]);
    expect(memories.get(id, PUBLIC)).toBeUndefined();
    expect(memories.list(PUBLIC)).toEqual([]);
  });

  it('re-indexes updates and filters by kind and excluded ids', () => {
    const { memories, w } = seed();
    const id = w('about foundation');
    const fact = w('foundation is his favorite book', PUBLIC, 'person_fact');
    const r = memories.update(id, { content: 'about asimov' }, PUBLIC, createTaint(PUBLIC));
    expect(r.ok).toBe(true);
    expect(memories.search(PUBLIC, 'foundation').map((h) => h.memory.id)).toEqual([fact]);
    expect(memories.search(PUBLIC, 'asimov').map((h) => h.memory.id)).toEqual([id]);
    expect(memories.search(PUBLIC, 'foundation', { kinds: ['note'] })).toEqual([]);
    expect(
      memories.search(PUBLIC, 'foundation asimov', { excludeIds: [fact] }).map((h) => h.memory.id),
    ).toEqual([id]);
  });

  it('treats FTS syntax in queries as plain words', () => {
    const { memories, w } = seed();
    w('NEAR AND OR "quoted" stuff');
    expect(() => memories.search(PUBLIC, 'NEAR( "x* AND -')).not.toThrow();
    expect(toFtsQuery('***')).toBeUndefined();
    expect(memories.search(PUBLIC, '   ')).toEqual([]);
  });
});

describe('listing', () => {
  it('filters by kind, person, status and audience', () => {
    const { memories, clock } = setupDb();
    const t = createTaint(privateTo(MORGAN));
    memories.write({ kind: 'promise', content: 'read the lyrics', personId: MORGAN }, t);
    clock.advance(1000);
    const done = memories.write(
      { kind: 'promise', content: 'check the news', personId: MORGAN },
      t,
    );
    if (!done.ok) throw new Error('x');
    memories.update(done.value.id, { status: 'done' }, privateTo(MORGAN), t);
    const open = memories.list(privateTo(MORGAN), {
      kinds: ['promise'],
      personId: MORGAN,
      statuses: ['open'],
    });
    expect(open.map((m) => m.content)).toEqual(['read the lyrics']);
    expect(memories.list(PUBLIC, { kinds: ['promise'] })).toEqual([]);
  });
});
