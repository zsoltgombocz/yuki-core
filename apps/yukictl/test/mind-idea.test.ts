import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createMindRepository,
  createProductionRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { decideIdea, revertMindEvent } from '../src/mind.js';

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

describe('accepting a video idea', () => {
  it('creates exactly one production; defer and decline create none; a private project is refused', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const idea = (vis = PUBLIC) =>
      unwrap(
        mind.createNode(
          {
            type: 'project',
            title: 'Tide pool guide',
            body: 'a guide',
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
          createTaint(vis),
        ),
      ).id;
    const productions = createProductionRepository(db, {
      clock,
      ids: createIdGenerator({ clock }),
    });
    const deferred = idea();
    expect(decideIdea(db, clock, deferred, 'defer')).toEqual({
      ok: true,
      id: deferred,
      decision: 'defer',
    });
    const declined = idea();
    decideIdea(db, clock, declined, 'decline');
    expect(productions.list()).toEqual([]);
    const accepted = idea();
    const first = decideIdea(db, clock, accepted, 'accept');
    const again = decideIdea(db, clock, accepted, 'accept');
    expect(first.ok && first.production).toBeTruthy();
    expect(again.ok && again.production).toBe(first.ok ? first.production : 'x');
    expect(productions.list().map((p) => [p.projectId, p.state, p.pitch])).toEqual([
      [accepted, 'idea_accepted', 'Ten weird creatures.'],
    ]);
    const priv = idea(privateTo('discord:2'));
    expect(decideIdea(db, clock, priv, 'accept')).toMatchObject({ ok: false, code: 'not_public' });
  });
});

describe('yukictl mind revert', () => {
  it('undoes one change and reports what it undid', () => {
    const clock = createFakeClock('2026-12-21T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const id = unwrap(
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
    ).id;
    unwrap(mind.updateNode(id, { score: 0.9 }, PUBLIC, createTaint(PUBLIC)));
    const last = db.prepare<[], { id: number }>('SELECT max(id) AS id FROM mind_events').get();
    expect(revertMindEvent(db, clock, last?.id ?? 0)).toEqual({
      ok: true,
      event: last?.id,
      node: id,
      undid: 'score',
    });
    expect(mind.get(id, PUBLIC)?.score).toBe(0.4);
    expect(revertMindEvent(db, clock, 12345)).toMatchObject({ ok: false, code: 'not_found' });
  });
});
