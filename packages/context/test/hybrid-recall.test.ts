import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createEmbeddingStore,
  createMemoryRepository,
  createTaint,
  migrate,
  openDatabase,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createFtsRecallIndex, createHybridRecallIndex } from '../src/index.js';

describe('hybrid recall', () => {
  it('finds a memory by meaning when no word matches, and ranks one found both ways first', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const store = createEmbeddingStore(db, { clock });
    const both = unwrap(
      memories.write(
        { kind: 'note', content: 'Cats purr when they are calm.' },
        createTaint(PUBLIC),
      ),
    ).id;
    const meaning = unwrap(
      memories.write(
        { kind: 'note', content: 'My kitten rumbles on my lap.' },
        createTaint(PUBLIC),
      ),
    ).id;
    store.put(both, 'm', Float32Array.from([0.9, 0.1]), 'a');
    store.put(meaning, 'm', Float32Array.from([0.8, 0.6]), 'b');
    const index = createHybridRecallIndex({
      fts: createFtsRecallIndex(memories),
      vectors: store,
      memories,
      model: 'm',
      minSimilarity: 0.3,
    });
    const words = index.search(PUBLIC, ['purr'], { excludeIds: [], limit: 10 });
    expect(words.map((c) => c.memory.id)).toEqual([both]);
    const hybrid = index.search(PUBLIC, ['purr'], {
      excludeIds: [],
      limit: 10,
      vector: Float32Array.from([1, 0]),
    });
    expect(hybrid.map((c) => c.memory.id)).toEqual([both, meaning]);
    expect(hybrid[0]?.relevance).toBeGreaterThan(hybrid[1]?.relevance ?? 1);
  });
});
