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
      nodeIds: ['n1', 'n2'],
    });
    expect(
      store
        .between('2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')
        .map((e) => [e.runId, e.thoughtSimilarity, e.findingSimilarity, e.visibility.kind]),
    ).toEqual([
      ['r1', 0.42, null, 'private'],
      ['r2', null, 0.61, 'public'],
    ]);
    // The nodes that reached the context; a row without them records an empty list.
    expect(
      store.between('2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z').map((e) => e.nodeIds),
    ).toEqual([[], ['n1', 'n2']]);
    // A row from before the column existed is "not measured".
    db.prepare(
      "INSERT INTO mind_exposure (run_id, ts, lane, visibility_json) VALUES ('old', '2026-12-22T11:00:00.000Z', 'x', '{\"kind\":\"public\"}')",
    ).run();
    expect(
      store.between('2026-12-22T11:00:00.000Z', '2026-12-22T12:00:00.000Z')[0]?.nodeIds,
    ).toBeNull();
    expect(store.prune('2026-12-22T00:00:00.000Z')).toBe(1);
    expect(store.between('2026-12-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')).toHaveLength(2);
  });
});
