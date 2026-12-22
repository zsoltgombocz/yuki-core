import { createFakeClock, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { PUBLIC, createMindExposureStore, migrate, openDatabase, privateTo } from '../src/index.js';

describe('the mind exposure store', () => {
  it('records replies by run, lists a range in order, and prunes old rows', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const store = createMindExposureStore(db, { clock });
    store.record({
      runId: 'r1',
      lane: 'discord:dm:1',
      visibility: privateTo('discord:1'),
      thoughtId: 't1',
      thoughtSimilarity: 0.42,
      findingId: null,
      findingSimilarity: null,
    });
    clock.set('2026-12-22T10:00:00.000Z');
    store.record({
      runId: 'r2',
      lane: 'discord:channel:2',
      visibility: PUBLIC,
      thoughtId: null,
      thoughtSimilarity: null,
      findingId: 'n1',
      findingSimilarity: 0.6,
    });
    // A second record of a run replaces the first.
    store.record({
      runId: 'r2',
      lane: 'discord:channel:2',
      visibility: PUBLIC,
      thoughtId: null,
      thoughtSimilarity: null,
      findingId: 'n1',
      findingSimilarity: 0.61,
    });
    expect(
      store
        .between('2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')
        .map((e) => [e.runId, e.thoughtSimilarity, e.findingSimilarity, e.visibility.kind]),
    ).toEqual([
      ['r1', 0.42, null, 'private'],
      ['r2', null, 0.61, 'public'],
    ]);
    expect(store.prune('2026-12-22T00:00:00.000Z')).toBe(1);
    expect(store.between('2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')).toHaveLength(1);
  });
});
