import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC,
  createInfluenceLabelStore,
  createMindRepository,
  createMindVectorStore,
  createTaint,
  indexMindVectors,
  migrate,
  openDatabase,
  opinionStatementId,
} from '../src/index.js';

describe('mind vectors and influence labels', () => {
  it('lists thoughts and opinion statements without a current vector, newest first, and keeps vectors', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const t1 = unwrap(
      mind.addThought({ text: 'Tide pools are tiny oceans.' }, createTaint(PUBLIC)),
    ).id;
    clock.advance(60_000);
    const t2 = unwrap(
      mind.addThought({ text: 'Bridges hum in the wind.' }, createTaint(PUBLIC)),
    ).id;
    const op = unwrap(
      mind.createNode(
        {
          type: 'opinion',
          title: 'Silence carries weight',
          body: 'Silence carries weight',
          status: 'active',
          score: 0.6,
          data: {
            statements: [
              {
                at: '2026-12-21T10:01:00.000Z',
                statement: 'Silence carries weight',
                confidence: 0.6,
              },
            ],
          },
          origin: 'reading',
        },
        createTaint(PUBLIC),
      ),
    ).id;
    const store = createMindVectorStore(db, { clock });
    const sid = opinionStatementId(op, '2026-12-21T10:01:00.000Z');
    expect(store.pending('m', 10).map((p) => [p.kind, p.id])).toEqual([
      ['opinion', sid],
      ['thought', t2],
      ['thought', t1],
    ]);
    expect(store.pending('m', 2)).toHaveLength(2);
    const first = store.pending('m', 10)[1];
    if (!first) throw new Error('none');
    store.put('thought', first.id, 'm', new Float32Array([1, 0]), first.hash);
    expect(store.pending('m', 10).map((p) => p.id)).toEqual([sid, t1]);
    // Another model still needs it.
    expect(store.pending('other', 10)).toHaveLength(3);
    store.put('reply', 'R1', 'm', new Float32Array([0, 1]), 'h');
    expect([...store.get('thought', [t2, t1]).keys()]).toEqual([t2]);
    expect(store.all('reply').get('R1')?.[1]).toBe(1);
    expect(store.count('thought')).toBe(1);
  });

  it('the index embeds a bounded batch per run with its own purpose and stops at a refused call', async () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    for (let i = 0; i < 3; i++) {
      unwrap(mind.addThought({ text: `thought ${String(i)}` }, createTaint(PUBLIC)));
      clock.advance(1000);
    }
    const store = createMindVectorStore(db, { clock });
    const purposes: string[] = [];
    let refuse = false;
    const embedder = {
      model: 'fake',
      embed: (texts: readonly string[], purpose: string) => {
        purposes.push(purpose);
        return Promise.resolve(
          refuse
            ? { ok: false as const, error: { code: 'budget_exceeded' } }
            : { ok: true as const, value: texts.map((_, i) => new Float32Array([i, 1])) },
        );
      },
    };
    expect(await indexMindVectors(store, embedder, 2)).toBe('2 embedded');
    expect(store.count('thought')).toBe(2);
    refuse = true;
    expect(await indexMindVectors(store, embedder, 2)).toBe('stopped after 0: budget_exceeded');
    refuse = false;
    expect(await indexMindVectors(store, embedder, 2)).toBe('1 embedded');
    expect(await indexMindVectors(store, embedder, 2)).toBe('0 embedded');
    expect(new Set(purposes)).toEqual(new Set(['mind_vectors']));
  });

  it('keeps one label per candidate, the latest winning', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const labels = createInfluenceLabelStore(db, { clock });
    labels.set({ kind: 'finding', runId: 'R1', itemId: 'N1', label: 'unsure', similarity: 0.2 });
    clock.advance(1000);
    labels.set({ kind: 'finding', runId: 'R1', itemId: 'N1', label: 'uses', similarity: 0.2 });
    labels.set({ kind: 'thought', runId: 'R1', itemId: 'N1', label: 'no', similarity: null });
    expect(labels.all().map((l) => [l.kind, l.label])).toEqual([
      ['finding', 'uses'],
      ['thought', 'no'],
    ]);
  });
});
