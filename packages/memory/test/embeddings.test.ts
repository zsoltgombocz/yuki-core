import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC,
  cosine,
  createEmbeddingStore,
  createMemoryRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '../src/index.js';

const v = (...xs: number[]) => Float32Array.from(xs);

function setup() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const store = createEmbeddingStore(db, { clock });
  return { clock, memories, store };
}

describe('the embedding store', () => {
  it('lists what needs a vector, and again once the text changed', () => {
    const s = setup();
    const id = unwrap(
      s.memories.write(
        { kind: 'note', content: 'Tide pools refill twice a day.' },
        createTaint(PUBLIC),
      ),
    ).id;
    const first = s.store.pending('m', ['note'], 10);
    expect(first.map((p) => p.id)).toEqual([id]);
    s.store.put(id, 'm', v(1, 0), first[0]?.hash ?? '');
    expect(s.store.pending('m', ['note'], 10)).toEqual([]);
    expect(s.store.count('m')).toBe(1);
    unwrap(
      s.memories.update(
        id,
        { content: 'Tide pools refill with every tide.' },
        PUBLIC,
        createTaint(PUBLIC),
      ),
    );
    expect(s.store.pending('m', ['note'], 10).map((p) => p.id)).toEqual([id]);
  });

  it('finds the most similar memories the audience may see, never a private one in public', () => {
    const s = setup();
    const pub = unwrap(
      s.memories.write({ kind: 'note', content: 'Octopus arms think.' }, createTaint(PUBLIC)),
    ).id;
    const priv = unwrap(
      s.memories.write(
        { kind: 'note', content: 'Morgan told me a secret about octopuses.' },
        createTaint(privateTo('discord:2')),
      ),
    ).id;
    s.store.put(pub, 'm', v(0.8, 0.6), 'a');
    // The private one is the closest match: it still never comes up in public.
    s.store.put(priv, 'm', v(1, 0), 'b');
    const q = v(1, 0);
    expect(
      s.store
        .search(PUBLIC, 'm', q, { kinds: ['note'], excludeIds: [], limit: 5, minSimilarity: 0.1 })
        .map((h) => h.id),
    ).toEqual([pub]);
    expect(
      s.store
        .search(privateTo('discord:2'), 'm', q, {
          kinds: ['note'],
          excludeIds: [],
          limit: 5,
          minSimilarity: 0.1,
        })
        .map((h) => h.id),
    ).toEqual([priv, pub]);
    expect(
      s.store.search(PUBLIC, 'm', q, {
        kinds: ['note'],
        excludeIds: [pub],
        limit: 5,
        minSimilarity: 0.1,
      }),
    ).toEqual([]);
    expect(cosine(v(1, 0), v(0, 1))).toBe(0);
  });

  it('compares against private memories only for the output guard', () => {
    const s = setup();
    const pub = unwrap(
      s.memories.write({ kind: 'note', content: 'Octopus arms think.' }, createTaint(PUBLIC)),
    ).id;
    const priv = unwrap(
      s.memories.write(
        { kind: 'person_fact', personId: 'discord:2', content: 'Taylor is moving to Lisbon.' },
        createTaint(privateTo('discord:2')),
      ),
    ).id;
    const gone = unwrap(
      s.memories.write(
        { kind: 'note', content: 'An archived private note.' },
        createTaint(privateTo('discord:3')),
      ),
    ).id;
    unwrap(
      s.memories.update(
        gone,
        { status: 'archived' },
        privateTo('discord:3'),
        createTaint(privateTo('discord:3')),
      ),
    );
    s.store.put(pub, 'm', v(1, 0), 'a');
    s.store.put(priv, 'm', v(0.9, 0.1), 'b');
    s.store.put(gone, 'm', v(1, 0), 'c');
    expect(
      s.store.searchPrivate('m', v(1, 0), { limit: 5, minSimilarity: 0.5 }).map((h) => h.id),
    ).toEqual([priv]);
    expect(s.store.searchPrivate('m', v(0, 1), { limit: 5, minSimilarity: 0.5 })).toEqual([]);
  });
});
