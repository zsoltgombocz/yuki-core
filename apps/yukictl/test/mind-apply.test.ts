import { createFakeClock, createIdGenerator, unwrap, type PersonId } from '@yuki/kernel';
import {
  createJobRepository,
  createMindStore,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyMindAction, mindCommand } from '../src/mind.js';

const OWNER = 'discord:1000000000000000001' as PersonId;
const MORGAN = 'discord:1000000000000000002' as PersonId;

function setup() {
  const clock = createFakeClock('2026-12-27T10:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const store = createMindStore(db, { clock, ids: createIdGenerator({ clock }) });
  return { clock, db, store };
}

describe('yukictl mind apply', () => {
  it('moves a node as the owner, keeping its label; a stale `from` and a bad move are refused', () => {
    const { clock, db, store } = setup();
    const c = unwrap(
      store.commit(
        { personId: MORGAN, what: 'send Morgan ten sci-fi books' },
        createTaint(privateTo(MORGAN)),
      ),
    );
    expect(
      applyMindAction(db, clock, 'mind_transition', {
        nodeId: c.id,
        to: 'dropped',
        from: 'waiting',
      }),
    ).toMatchObject({ status: 'refused', code: 'stale' });
    expect(
      applyMindAction(db, clock, 'mind_transition', { nodeId: c.id, to: 'acknowledged' }),
    ).toMatchObject({ status: 'refused', code: 'invalid_transition' });
    expect(
      applyMindAction(db, clock, 'mind_transition', {
        nodeId: c.id,
        to: 'dropped',
        from: 'open',
        reason: 'not needed any more',
      }),
    ).toMatchObject({ status: 'applied', code: 'ok' });
    const node = store.get(c.id, privateTo(MORGAN));
    expect(node?.status).toBe('dropped');
    expect(node?.visibility).toEqual(privateTo(MORGAN));
    expect(store.get(c.id, { kind: 'public' })).toBeUndefined();
    expect(
      applyMindAction(db, clock, 'mind_transition', { nodeId: 'nope', to: 'dropped' }),
    ).toMatchObject({ status: 'refused', code: 'not_found' });
  });

  it('answers her question, decides a gap, and sets the mode the daemon starts with', () => {
    const { clock, db, store } = setup();
    const owner = createTaint(privateTo(OWNER));
    const a = unwrap(
      store.ask({ personId: OWNER, question: 'Which city is the demo in?', why: 'venue' }, owner),
    );
    expect(
      applyMindAction(db, clock, 'ask_answer', { askId: a.id, text: 'Budapest' }),
    ).toMatchObject({ status: 'applied' });
    expect(store.get(a.id, privateTo(OWNER))?.status).toBe('answered');
    const g = unwrap(
      store.recordGap({ capability: 'calendar', detail: 'no calendar tool' }, owner),
    );
    expect(
      applyMindAction(db, clock, 'capability_decide', { id: g.id, decision: 'defer' }),
    ).toMatchObject({ status: 'applied', message: `${g.id}: left for later` });
    expect(
      applyMindAction(db, clock, 'capability_decide', { id: g.id, decision: 'decline' }),
    ).toMatchObject({ status: 'applied', message: `${g.id}: wontfix` });
    expect(applyMindAction(db, clock, 'mode_set', { mode: 'quiet' })).toMatchObject({
      status: 'applied',
    });
    expect(createJobRepository(db, { clock }).get('orchestrator')?.state).toMatchObject({
      mode: 'quiet',
    });
    expect(applyMindAction(db, clock, 'mode_set', { paused: true })).toMatchObject({
      status: 'refused',
      code: 'not_allowed',
    });
    expect(applyMindAction(db, clock, 'mode_set', {})).toMatchObject({ code: 'invalid_request' });
  });

  it('reads the params from stdin and prints one JSON line', () => {
    const clock = createFakeClock('2026-12-27T10:00:00Z');
    const dbFile = join(mkdtempSync(join(tmpdir(), 'yukictl-mind-')), 'yuki.db');
    const db = openDatabase(dbFile);
    unwrap(migrate(db, { clock }));
    db.close();
    const out: string[] = [];
    const code = mindCommand(
      { timezone: 'Europe/Budapest' } as never,
      'apply',
      'mind_transition',
      { json: true },
      {
        clock,
        out: (l) => out.push(l),
        readInput: () => '{"nodeId":"nope","to":"dropped"}',
        dbFile,
      },
    );
    expect(code).toBe(1);
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({ status: 'refused', code: 'not_found' });
  });
});
