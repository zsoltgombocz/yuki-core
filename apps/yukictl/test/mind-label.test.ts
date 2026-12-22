import { createFakeClock, unwrap } from '@yuki/kernel';
import {
  createMindExposureStore,
  createMindVectorStore,
  migrate,
  openDatabase,
  PUBLIC,
  readInfluenceLabels,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { labelInfluence } from '../src/mind.js';

describe('yukictl mind label', () => {
  it('labels a candidate the reply really had, with its similarity; anything else is refused', () => {
    const clock = createFakeClock('2026-12-22T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    createMindExposureStore(db, { clock }).record({
      runId: 'R1',
      lane: 'discord:dm:1',
      visibility: PUBLIC,
      thoughtId: 'T1',
      thoughtSimilarity: 0.41,
      findingId: 'N1',
      findingSimilarity: 0.22,
    });
    const vectors = createMindVectorStore(db, { clock });
    vectors.put('reply', 'R1', 'm', new Float32Array([1, 0]), 'h');
    vectors.put('opinion', 'O1@2026-12-21T10:00:00.000Z', 'm', new Float32Array([1, 1]), 'h');

    expect(labelInfluence(db, clock, 'finding', 'R1', 'N1', 'uses')).toEqual({
      ok: true,
      kind: 'finding',
      runId: 'R1',
      itemId: 'N1',
      label: 'uses',
      similarity: 0.22,
    });
    expect(labelInfluence(db, clock, 'thought', 'R1', 'T1', 'no')).toMatchObject({
      similarity: 0.41,
    });
    expect(
      labelInfluence(db, clock, 'opinion', 'R1', 'O1@2026-12-21T10:00:00.000Z', 'unsure'),
    ).toMatchObject({ ok: true, similarity: 0.707 });
    // The reply carried another finding, or never existed, or has no vector to compare.
    expect(labelInfluence(db, clock, 'finding', 'R1', 'N2', 'uses')).toMatchObject({
      ok: false,
      code: 'unknown_candidate',
    });
    expect(labelInfluence(db, clock, 'thought', 'R9', 'T1', 'uses')).toMatchObject({ ok: false });
    expect(
      labelInfluence(db, clock, 'opinion', 'R9', 'O1@2026-12-21T10:00:00.000Z', 'uses'),
    ).toMatchObject({ ok: false });
    expect(readInfluenceLabels(db).map((l) => [l.kind, l.label])).toEqual([
      ['finding', 'uses'],
      ['thought', 'no'],
      ['opinion', 'unsure'],
    ]);
  });
});
