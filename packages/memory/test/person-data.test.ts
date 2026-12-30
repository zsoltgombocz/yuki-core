import { unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC,
  PURGED_TEXT,
  createMindStore,
  createPersonDataStore,
  createTaint,
  privateTo,
  type Audience,
} from '../src/index.js';
import { MORGAN, TAYLOR, setupDb } from './helpers.js';

const LANE = `web:talk:${MORGAN}`;
const OWNER = 'discord:1000000000000000009';

function setup() {
  const s = setupDb();
  const mind = createMindStore(s.db, { clock: s.clock, ids: s.ids });
  const store = createPersonDataStore(s.db, { memories: s.memories, messages: s.messages });
  const session = s.sessions.current(LANE);
  const say = (role: 'user' | 'yuki', text: string) => {
    s.clock.advance(1000);
    s.messages.append({
      sessionId: session.id,
      role,
      channel: LANE,
      text,
      visibility: privateTo(MORGAN),
      ...(role === 'user' ? { personId: MORGAN } : {}),
    });
  };
  const remember = (content: string, audience: Audience, kind: 'person_fact' | 'note' = 'note') =>
    unwrap(
      s.memories.write(
        { kind, personId: MORGAN, content, stricter: audience },
        createTaint(PUBLIC),
      ),
    ).id;
  const node = (title: string, audience: Audience) =>
    unwrap(
      mind.createNode(
        {
          type: 'situation',
          title,
          status: 'ongoing',
          origin: 'conversation',
          people: [{ personId: MORGAN, role: 'about' }],
        },
        createTaint(audience),
      ),
    ).id;
  return { ...s, mind, store, say, remember, node };
}

const LIMITS = { messages: 100, memories: 100, mindNodes: 100 };

/** A stored event of a channel with one picture (by content hash). */
function eventWithPicture(
  db: ReturnType<typeof setupDb>['db'],
  id: string,
  channel: string,
  sha: string,
) {
  db.prepare(
    `INSERT INTO events (id, ts, ts_ms, source, channel, person_id, person_name, kind, text,
       addressed, visibility_json, status)
     VALUES (?, '2026-12-11T09:00:00.000Z', 0, 'web_chat', ?, ?, 'Morgan', 'message', 'look at this',
       1, ?, 'done')`,
  ).run(id, channel, MORGAN, JSON.stringify(privateTo(MORGAN)));
  db.prepare(
    `INSERT INTO attachments (id, event_id, kind, mime, bytes, sha256, storage_path,
       visibility_json, created_at)
     VALUES (?, ?, 'image', 'image/png', 3, ?, ?, ?, '2026-12-11T09:00:00.000Z')`,
  ).run(`A-${id}`, id, sha, `/data/attachments/${sha}`, JSON.stringify(privateTo(MORGAN)));
}

describe("a person's own data", () => {
  it('holds only what is private to that person alone: never another person, a group or public', () => {
    const s = setup();
    s.say('user', 'I keep bees');
    s.say('yuki', 'bees? tell me more');
    const mine = s.remember('Morgan keeps bees (honeycomb77)', privateTo(MORGAN), 'person_fact');
    s.remember("Taylor's locker code is bluepear7", privateTo(TAYLOR));
    s.remember('the group trip (sharedfig5)', privateTo(MORGAN, TAYLOR));
    s.remember("the owner's note about Morgan (lemonkite3)", privateTo(OWNER));
    s.remember('a public fact (plainsky8)', PUBLIC);
    const myNode = s.node('Morgan waits for the swarm (waxmoth21)', privateTo(MORGAN));
    s.node('Morgan and Taylor plan a trip (sharednode4)', privateTo(MORGAN, TAYLOR));

    const got = s.store.collect(MORGAN, LANE, LIMITS);
    expect(got.messages.map((m) => [m.role, m.text])).toEqual([
      ['person', 'I keep bees'],
      ['yuki', 'bees? tell me more'],
    ]);
    expect(got.memories.map((m) => m.id)).toEqual([mine]);
    expect(got.mindNodes.map((n) => n.id)).toEqual([myNode]);
    const text = JSON.stringify(got);
    for (const leak of ['bluepear7', 'sharedfig5', 'lemonkite3', 'plainsky8', 'sharednode4'])
      expect(text).not.toContain(leak);
    expect(got.truncated).toEqual({ messages: false, memories: false, mindNodes: false });
  });

  it('keeps the newest within the bounds and says so', () => {
    const s = setup();
    for (let i = 0; i < 5; i++) s.say('user', `message ${String(i)}`);
    for (let i = 0; i < 3; i++) {
      s.clock.advance(1000);
      s.remember(`fact ${String(i)}`, privateTo(MORGAN));
    }
    const got = s.store.collect(MORGAN, LANE, { messages: 2, memories: 2, mindNodes: 2 });
    expect(got.messages.map((m) => m.text)).toEqual(['message 3', 'message 4']);
    expect(got.memories.map((m) => m.content)).toEqual(['fact 2', 'fact 1']);
    expect(got.truncated).toEqual({ messages: true, memories: true, mindNodes: false });
  });

  it('erases their lane and what is theirs alone; what is shared or someone else stays', () => {
    const s = setup();
    s.say('user', 'I keep bees');
    s.say('yuki', 'bees? tell me more');
    const mine = s.remember('Morgan keeps bees (honeycomb77)', privateTo(MORGAN), 'person_fact');
    const taylors = s.remember("Taylor's locker code is bluepear7", privateTo(TAYLOR));
    const shared = s.remember('the group trip (sharedfig5)', privateTo(MORGAN, TAYLOR));
    const myNode = s.node('Morgan waits for the swarm (waxmoth21)', privateTo(MORGAN));
    const sharedNode = s.node(
      'Morgan and Taylor plan a trip (sharednode4)',
      privateTo(MORGAN, TAYLOR),
    );
    // Another lane of theirs (a Discord channel with others) is not the talk page's.
    const other = s.sessions.current('discord:ch:1');
    s.messages.append({
      sessionId: other.id,
      role: 'user',
      channel: 'discord:ch:1',
      text: 'hello channel',
      visibility: PUBLIC,
      personId: MORGAN,
    });

    eventWithPicture(s.db, 'E1', LANE, 'onlyhere');
    eventWithPicture(s.db, 'E2', LANE, 'samebytes');
    eventWithPicture(s.db, 'E3', 'discord:dm:1', 'samebytes');

    const erased = s.store.erase(MORGAN, LANE);
    // A picture file goes only when nothing stored still uses the same bytes.
    expect(erased.files).toEqual(['/data/attachments/onlyhere']);
    const events = s.db
      .prepare<[], { id: string; text: string | null; person_name: string | null }>(
        'SELECT id, text, person_name FROM events ORDER BY id',
      )
      .all();
    expect(events).toEqual([
      { id: 'E1', text: null, person_name: null },
      { id: 'E2', text: null, person_name: null },
      { id: 'E3', text: 'look at this', person_name: 'Morgan' },
    ]);
    expect(
      s.db.prepare<[], { event_id: string }>('SELECT event_id FROM attachments').all(),
    ).toEqual([{ event_id: 'E3' }]);
    expect(erased).toMatchObject({ messages: 2, memories: 1, mindNodes: 1 });
    expect(s.messages.listChannel(LANE, privateTo(MORGAN))).toEqual([]);
    expect(s.messages.listChannel('discord:ch:1', PUBLIC).map((m) => m.text)).toEqual([
      'hello channel',
    ]);
    // Forgotten for good, like the forget tool: no content left, not even in its revisions.
    const row = s.db
      .prepare<[string], { content: string; status: string }>(
        'SELECT content, status FROM memories WHERE id = ?',
      )
      .get(mine);
    expect(row).toEqual({ content: PURGED_TEXT, status: 'deleted' });
    expect(
      JSON.stringify(s.db.prepare('SELECT content FROM memory_revisions').all()),
    ).not.toContain('honeycomb77');
    expect(s.mind.get(myNode, privateTo(MORGAN))).toBeUndefined();
    expect(s.memories.get(taylors, privateTo(TAYLOR))?.content).toContain('bluepear7');
    expect(s.memories.get(shared, privateTo(MORGAN, TAYLOR))?.content).toContain('sharedfig5');
    expect(s.mind.get(sharedNode, privateTo(MORGAN, TAYLOR))?.title).toContain('sharednode4');
    // Nothing left to give them afterwards.
    const after = s.store.collect(MORGAN, LANE, LIMITS);
    expect(after).toMatchObject({ messages: [], memories: [], mindNodes: [] });
    // A second erase finds nothing and fails nothing.
    expect(s.store.erase(MORGAN, LANE)).toMatchObject({ messages: 0, memories: 0, mindNodes: 0 });
  });
});
