import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { PUBLIC, createMindRepository, createTaint, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { decideIdea } from '../src/mind.js';

describe('yukictl mind idea', () => {
  it('records the owner decision on the project and the timeline; nothing without an idea', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const taint = createTaint(PUBLIC);
    const plain = unwrap(
      mind.createNode(
        {
          type: 'project',
          title: 'Night trains',
          body: 'a map',
          status: 'active',
          origin: 'own_thought',
        },
        taint,
      ),
    ).id;
    const withIdea = unwrap(
      mind.createNode(
        {
          type: 'project',
          title: 'Tide pool guide',
          body: 'a short guide',
          status: 'active',
          origin: 'own_thought',
          data: {
            video: {
              status: 'proposed',
              pitch: 'Ten weird creatures.',
              proposedAt: '2026-12-20T10:00:00.000Z',
            },
          },
        },
        taint,
      ),
    ).id;
    expect(decideIdea(db, clock, plain, 'accept')).toMatchObject({
      ok: false,
      code: 'unknown_idea',
    });
    expect(decideIdea(db, clock, 'NOPE', 'accept')).toMatchObject({
      ok: false,
      code: 'unknown_idea',
    });
    expect(decideIdea(db, clock, withIdea, 'defer')).toEqual({
      ok: true,
      id: withIdea,
      decision: 'defer',
    });
    expect(mind.get(withIdea, PUBLIC)?.data.video).toMatchObject({
      status: 'deferred',
      decidedAt: '2026-12-21T10:00:00.000Z',
    });
    const last = db
      .prepare<[string], { type: string; data_json: string }>(
        'SELECT type, data_json FROM mind_events WHERE node_id = ? ORDER BY id DESC LIMIT 1',
      )
      .get(withIdea);
    expect(last?.type).toBe('video_decision');
    expect(JSON.parse(last?.data_json ?? '{}')).toMatchObject({
      timeline: 'the owner deferred the video idea: Tide pool guide',
    });
  });
});
