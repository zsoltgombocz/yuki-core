import { createFakeClock, createIdGenerator, createNullLogger, unwrap } from '@yuki/kernel';
import { PUBLIC, createMemoryRepository, migrate, openDatabase } from '@yuki/memory';
import type { MindLoop } from '@yuki/slowloop';
import { describe, expect, it } from 'vitest';
import { createPresenceMemory } from '../src/presence-memory.js';

const TAYLOR = 'discord:222222222222222222';
const STRANGER = 'discord:999999999999999999';

function setup() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
  db.prepare(
    "INSERT INTO sessions (id, channel, day, started_at) VALUES ('S', 'discord:ch:1', '2026-12-21', '2026-12-21T09:00:00.000Z')",
  ).run();
  const msg = db.prepare(
    "INSERT INTO messages (id, session_id, ts, role, person_id, channel, text, visibility_json) VALUES (?, 'S', '2026-12-21T09:00:00.000Z', 'user', ?, 'discord:ch:1', 'x', '{}')",
  );
  for (let i = 0; i < 20; i++) msg.run(`M${String(i)}`, TAYLOR);
  msg.run('MS', STRANGER);
  const sparks: Parameters<MindLoop['spark']>[0][] = [];
  const pm = createPresenceMemory({
    db,
    memories,
    config: { enabled: true, min_messages: 20, keep_days: 30, fact_after_days: 3 },
    clock,
    timezone: 'Europe/Budapest',
    spark: (x) => {
      sparks.push(x);
      return 'SP';
    },
    logger: createNullLogger(),
  });
  const days = () =>
    db.prepare<[], { n: number }>('SELECT count(*) AS n FROM presence_days').get()?.n ?? 0;
  return { clock, db, memories, pm, sparks, days };
}

describe('remembered presence', () => {
  it('only for people she knows, by the day, never times; something new is a weak spark', () => {
    const s = setup();
    s.pm.observe(STRANGER, 'Idegen', [{ type: 'playing', name: 'Hades' }]);
    expect(s.days()).toBe(0);
    s.pm.observe(TAYLOR, 'Taylor', [{ type: 'playing', name: 'Hades' }]);
    s.pm.observe(TAYLOR, 'Taylor', [{ type: 'playing', name: 'Hades' }]);
    expect(s.days()).toBe(1);
    expect(s.sparks).toEqual([
      {
        kind: 'presence',
        text: 'Taylor plays Hades now',
        strength: 0.4,
        audience: PUBLIC,
        personId: TAYLOR,
      },
    ]);
    const cols = s.db.prepare('PRAGMA table_info(presence_days)').all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual(['person_id', 'day', 'kind', 'name']);
  });

  it('a name seen on 3 days becomes a public fact; old days are deleted; !presence off forgets', () => {
    const s = setup();
    for (let d = 0; d < 3; d++) {
      s.pm.observe(TAYLOR, 'Taylor', [
        { type: 'listening', name: 'Spotify', details: 'Nocturne', state: 'Lumen' },
      ]);
      s.clock.advance(86_400_000);
    }
    s.pm.digest();
    const facts = s.memories.list(PUBLIC, { kinds: ['person_fact'], personId: TAYLOR });
    expect(facts.map((f) => f.content)).toEqual([
      'listens to Lumen (seen on 3 of the last 30 days)',
    ]);
    s.clock.advance(31 * 86_400_000);
    s.pm.digest();
    expect(s.days()).toBe(0);
    expect(
      s.memories.list(PUBLIC, { kinds: ['person_fact'], personId: TAYLOR, statuses: ['open'] }),
    ).toEqual([]);
    s.pm.observe(TAYLOR, 'Taylor', [{ type: 'playing', name: 'Celeste' }]);
    s.pm.forget(TAYLOR);
    expect(s.days()).toBe(0);
  });
});

describe('remembered presence with private listening (music on)', () => {
  it('listening kept before the upgrade is removed and never turns into a public fact again', () => {
    const s = setup();
    // Before music was on: three days of listening and a public fact from them, plus a game.
    for (let d = 0; d < 3; d++) {
      s.pm.observe(TAYLOR, 'Taylor', [
        { type: 'listening', name: 'Spotify', details: 'Nocturne', state: 'Lumen' },
        { type: 'playing', name: 'Hades' },
      ]);
      s.clock.advance(86_400_000);
    }
    s.pm.digest();
    const open = () =>
      s.memories
        .list(PUBLIC, { kinds: ['person_fact'], personId: TAYLOR, statuses: ['open'] })
        .map((f) => f.title);
    expect(open().sort()).toEqual(['presence:listening:Lumen', 'presence:playing:Hades']);
    // Music turned on with this person as the owner: a fresh presence memory at start.
    const pm = createPresenceMemory({
      db: s.db,
      memories: s.memories,
      config: { enabled: true, min_messages: 20, keep_days: 30, fact_after_days: 3 },
      clock: s.clock,
      timezone: 'Europe/Budapest',
      privateListening: TAYLOR,
      logger: createNullLogger(),
    });
    expect(open()).toEqual(['presence:playing:Hades']);
    const listeningDays = () =>
      s.db
        .prepare<[], { n: number }>(
          "SELECT count(*) AS n FROM presence_days WHERE kind = 'listening'",
        )
        .get()?.n ?? 0;
    expect(listeningDays()).toBe(0);
    for (let d = 0; d < 3; d++) {
      pm.observe(TAYLOR, 'Taylor', [
        { type: 'listening', name: 'Spotify', details: 'Nocturne', state: 'Lumen' },
      ]);
      s.clock.advance(86_400_000);
    }
    pm.digest();
    expect(listeningDays()).toBe(0);
    expect(open()).toEqual(['presence:playing:Hades']);
  });
});
