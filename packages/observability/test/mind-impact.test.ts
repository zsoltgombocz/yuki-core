import { defaultLaneNamer } from '@yuki/context';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createMindExposureStore,
  createMindRepository,
  createTaint,
  migrate,
  openDatabase,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { mindExposures, mindImpact } from '../src/index.js';

describe('the mind in replies', () => {
  it('counts replies with a thought or finding, sums up the similarities and names the closest', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const store = createMindExposureStore(db, { clock });
    const t = unwrap(mind.addThought({ text: 'Tide pools are tiny oceans.' }, createTaint(PUBLIC)));
    const row = (runId: string, thought: number | null, finding?: number) => ({
      runId,
      lane: 'discord:channel:1',
      visibility: PUBLIC,
      thoughtId: thought === null ? null : t.id,
      thoughtSimilarity: thought,
      findingId: finding === undefined ? null : 'gone',
      findingSimilarity: finding ?? null,
    });
    store.record(row('r1', 0.2));
    store.record(row('r2', 0.35));
    store.record(row('r3', 0.55, 0.45));
    store.record(row('r4', null));
    const exposures = mindExposures(
      db,
      defaultLaneNamer,
      '2026-12-21T00:00:00.000Z',
      '2026-12-22T00:00:00.000Z',
    );
    const impact = mindImpact(db, exposures);
    expect(impact).toMatchObject({
      replies: 4,
      withThought: 3,
      withFinding: 1,
      distinctThoughts: 1,
      thought: { measured: 3, median: 0.35, under30: 1, under40: 1, under50: 0, atLeast50: 1 },
      finding: { measured: 1, median: 0.45, under50: 1 },
    });
    expect(impact.closest.map((c) => [c.runId, c.kind, c.similarity, c.excerpt])).toEqual([
      ['r3', 'thought', 0.55, 'Tide pools are tiny oceans.'],
      ['r3', 'finding', 0.45, null],
      ['r2', 'thought', 0.35, 'Tide pools are tiny oceans.'],
      ['r1', 'thought', 0.2, 'Tide pools are tiny oceans.'],
    ]);
  });
});
