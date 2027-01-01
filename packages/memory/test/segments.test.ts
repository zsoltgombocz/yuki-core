import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  PUBLIC,
  createDayEventRepository,
  createMemoryRepository,
  createSegmentRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '../src/index.js';
import { TAYLOR, MORGAN, setupDb } from './helpers.js';

const CH = 'discord:ch:1';
const DM_J = 'discord:dm:2';

function world() {
  const s = setupDb();
  const segments = createSegmentRepository(s.db, {
    clock: s.clock,
    ids: s.ids,
    messages: s.messages,
    memories: s.memories,
  });
  const say = (channel: string, who: string | null, text: string, vis = PUBLIC) => {
    const session = s.sessions.current(channel);
    s.clock.advance(1000);
    return s.messages.append({
      sessionId: session.id,
      role: who === null ? 'yuki' : 'user',
      ...(who !== null ? { personId: who } : {}),
      channel,
      text,
      visibility: vis,
    }).id;
  };
  return { ...s, segments, say };
}

describe('segments', () => {
  it('close the open messages of a session; small segments stay verbatim', () => {
    const w = world();
    for (let i = 0; i < 3; i++) w.say(CH, TAYLOR, `hi ${String(i)}`);
    expect(w.segments.open()).toMatchObject([{ channel: CH, count: 3 }]);
    const seg = w.segments.close(w.sessions.current(CH).id, { minToSummarize: 8 });
    expect(seg).toMatchObject({ messageCount: 3, status: 'verbatim', visibility: PUBLIC });
    expect(w.segments.open()).toEqual([]);
    expect(w.segments.close(w.sessions.current(CH).id, { minToSummarize: 8 })).toBeUndefined();
  });

  it('closes only the oldest max messages, and big segments wait for a summary', () => {
    const w = world();
    for (let i = 0; i < 10; i++) w.say(CH, TAYLOR, `m${String(i)}`);
    const seg = w.segments.close(w.sessions.current(CH).id, { max: 8, minToSummarize: 8 });
    expect(seg?.status).toBe('pending');
    expect(w.segments.open()[0]?.count).toBe(2);
    expect(w.segments.messagesOf(seg?.id ?? '', PUBLIC).map((m) => m.text)).toEqual([
      'm0',
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
      'm6',
      'm7',
    ]);
    expect(w.segments.pending().map((p) => p.id)).toEqual([seg?.id]);
    expect(w.segments.markFailed(seg?.id ?? '', 3)).toBe('pending');
    expect(w.segments.markFailed(seg?.id ?? '', 3)).toBe('pending');
    expect(w.segments.markFailed(seg?.id ?? '', 3)).toBe('verbatim');
  });

  it('summaries are returned only to audiences that may see them', () => {
    const w = world();
    for (let i = 0; i < 8; i++) w.say(DM_J, TAYLOR, `secret ${String(i)}`, privateTo(TAYLOR));
    const seg = w.segments.close(w.sessions.current(DM_J).id, { minToSummarize: 8 });
    expect(seg?.visibility).toEqual(privateTo(TAYLOR));
    const mem = unwrap(
      w.memories.write(
        { kind: 'segment', content: 'Taylor shared secrets' },
        createTaint(privateTo(TAYLOR)),
      ),
    );
    w.segments.markSummarized(seg?.id ?? '', mem.id);
    expect(w.segments.summaries([seg?.id ?? ''], PUBLIC).size).toBe(0);
    expect(
      w.segments.summaries([seg?.id ?? ''], privateTo(TAYLOR)).get(seg?.id ?? '')?.content,
    ).toBe('Taylor shared secrets');
  });
});

describe('message search and context', () => {
  it('finds user messages of the participant or of sessions they took part in, never Yuki', () => {
    const w = world();
    const own = w.say(CH, MORGAN, 'the comet tail was green');
    w.say(CH, null, 'comet tails can look green from C2 gas');
    const other = w.say(CH, TAYLOR, 'green comet photos are up');
    const elsewhere = w.say('discord:ch:9', TAYLOR, 'another green comet thread');
    const hits = w.messages
      .search(PUBLIC, 'green comet', { participant: MORGAN })
      .map((h) => h.message.id);
    expect(new Set(hits)).toEqual(new Set([own, other]));
    expect(hits).not.toContain(elsewhere);
    expect(
      w.messages
        .search(PUBLIC, 'green comet', { participant: MORGAN, excludeIds: [own] })
        .map((h) => h.message.id),
    ).toEqual([other]);
  });

  it('is audience-scoped', () => {
    const w = world();
    w.say(DM_J, TAYLOR, 'my private green comet', privateTo(TAYLOR));
    expect(w.messages.search(PUBLIC, 'green', { participant: TAYLOR })).toEqual([]);
    expect(w.messages.search(privateTo(TAYLOR), 'green', { participant: TAYLOR })).toHaveLength(1);
  });

  it('around returns up to the radius on each side within the session', () => {
    const w = world();
    const ids = Array.from({ length: 7 }, (_, i) => w.say(CH, TAYLOR, `n${String(i)}`));
    expect(w.messages.around(ids[3] ?? '', PUBLIC, 2).map((m) => m.text)).toEqual([
      'n1',
      'n2',
      'n3',
      'n4',
      'n5',
    ]);
    expect(w.messages.around(ids[0] ?? '', PUBLIC, 2).map((m) => m.text)).toEqual([
      'n0',
      'n1',
      'n2',
    ]);
  });
});

describe('day events', () => {
  it('are audience-scoped', () => {
    const w = world();
    const ev = createDayEventRepository(w.db, { clock: w.clock, ids: w.ids });
    ev.record({
      kind: 'delivery_held',
      channel: CH,
      personId: null,
      text: 'held',
      visibility: privateTo(MORGAN),
    });
    ev.record({
      kind: 'reminder_fired',
      channel: DM_J,
      personId: TAYLOR,
      text: 'bed',
      visibility: privateTo(TAYLOR),
    });
    expect(ev.listSince(privateTo(MORGAN), '2000-01-01').map((e) => e.text)).toEqual(['held']);
    expect(ev.listSince(PUBLIC, '2000-01-01')).toEqual([]);
  });
});

describe('migration 0003', () => {
  it('keeps existing memories, revisions and search when the memories table is rebuilt', () => {
    const clock = createFakeClock('2026-12-11T09:00:00Z');
    const ids = createIdGenerator({ clock });
    const db = openDatabase(':memory:');
    // apply 0001 and 0002 only
    const dir = DEFAULT_MIGRATIONS_DIR;
    db.exec(readFileSync(join(dir, '0001_initial.sql'), 'utf8'));
    db.exec(readFileSync(join(dir, '0002_memory_revisions.sql'), 'utf8'));
    const pre = createMemoryRepository(db, { clock, ids });
    db.exec(
      `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)`,
    );
    const all = unwrap(migrate(openDatabase(':memory:'), { clock })); // sanity: full chain applies on empty
    expect(all).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
      27, 28, 29, 30, 31, 32, 33, 34, 40, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    ]);
    // record 1 and 2 as applied with their real checksums, then migrate the rest
    const fresh = openDatabase(':memory:');
    unwrap(migrate(fresh, { clock }));
    const rows = fresh
      .prepare<[], { version: number; name: string; checksum: string }>(
        'SELECT version, name, checksum FROM schema_migrations WHERE version < 3',
      )
      .all();
    for (const r of rows)
      db.prepare('INSERT INTO schema_migrations VALUES (?, ?, ?, ?)').run(
        r.version,
        r.name,
        r.checksum,
        'x',
      );
    const { id } = unwrap(
      pre.write({ kind: 'note', content: 'kept comet note' }, createTaint(PUBLIC)),
    );
    unwrap(pre.update(id, { content: 'kept comet note v2' }, PUBLIC, createTaint(PUBLIC)));
    expect(unwrap(migrate(db, { clock }))).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
      28, 29, 30, 31, 32, 33, 34, 40, 50, 51, 52, 53, 54, 55, 56, 57, 58,
    ]);
    const post = createMemoryRepository(db, { clock, ids });
    expect(post.get(id, PUBLIC)?.content).toBe('kept comet note v2');
    expect(post.history(id, PUBLIC)).toHaveLength(1);
    expect(post.search(PUBLIC, 'comet').map((h) => h.memory.id)).toEqual([id]);
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    unwrap(post.write({ kind: 'segment', content: 'a segment' }, createTaint(PUBLIC)));
  });
});
