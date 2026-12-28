import { createFakeClock, unwrap } from '@yuki/kernel';
import { migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { anonymizeJsonText } from '../src/index.js';

function db() {
  const d = openDatabase(':memory:');
  unwrap(migrate(d, { clock: createFakeClock('2026-12-12T20:00:00Z') }));
  const x = (sql: string, ...a: unknown[]) => d.prepare(sql).run(...a);
  x(
    "INSERT INTO persons (id, display_name, created_at) VALUES ('discord:360000000000000001', 'Ádám Kovács', '2026-12-01T00:00:00Z')",
  );
  x(
    "INSERT INTO persons (id, display_name, created_at) VALUES ('twitch:zxquillgamer', 'Quill', '2026-12-01T00:00:00Z')",
  );
  x("INSERT INTO person_ids VALUES ('twitch:zxquillgamer', 'twitch:zxquillgamer')");
  x("INSERT INTO person_ids VALUES ('twitch:98765432', 'twitch:zxquillgamer')");
  x("INSERT INTO person_ids VALUES ('web:sess9f3k2q', 'discord:360000000000000001')");
  return d;
}

describe('anonymize (canaries)', () => {
  it('replaces inflected names in any script, every platform id and the lanes built from them', () => {
    const text = JSON.stringify({
      a: 'Ádámnak mondtam, hogy Kovácséknál vacsorázunk; ádámmal is beszéltem',
      b: 'Quillnek írtam a twitch:chat:zxquillgamer csatornán',
      lane: 'web:talk:sess9f3k2q',
      ids: ['twitch:98765432', 'web:sess9f3k2q', 'twitch:zxquillgamer'],
      raw: 'login zxquillgamer and 98765432',
    });
    const out = anonymizeJsonText(db(), text);
    for (const leak of [
      'Ádám',
      'ádám',
      'Kovács',
      'Quill',
      'zxquillgamer',
      'sess9f3k2q',
      '98765432',
      '360000000000000001',
    ])
      expect(out, leak).not.toContain(leak);
    const doc = JSON.parse(out) as { a: string; lane: string; ids: string[] };
    expect(doc.a).toContain('Person-1nak');
    expect(doc.a).toContain('Person-1éknál');
    expect(doc.lane).toBe('web:talk:p1');
    expect(doc.ids).toEqual(['anon:p2', 'anon:p1', 'anon:p2']);
  });

  it('keeps numbers and structure: the output parses and has the same shape', () => {
    const input = {
      score: 0.7178670000000001,
      count: 1234567,
      big: 98765432,
      snowflakeNumber: 1234567890123456,
      flags: [true, false, null],
      nested: [{ weight: 0.0000001234567, text: 'Quill said 0.7178670000000001 and 0.98765432' }],
      byPerson: { 'discord:360000000000000001': 2, '111122223333444455': 1, score: 3 },
      note: 'channel 111122223333444455 and user 360000000000000001, login 98765432',
    };
    const out = anonymizeJsonText(db(), JSON.stringify(input));
    const doc = JSON.parse(out) as typeof input & { byPerson: Record<string, number> };
    expect(doc.score).toBe(0.7178670000000001);
    expect(doc.count).toBe(1234567);
    expect(doc.big).toBe(98765432);
    expect(doc.snowflakeNumber).toBe(input.snowflakeNumber);
    expect(doc.flags).toEqual([true, false, null]);
    expect(doc.nested[0]?.weight).toBe(0.0000001234567);
    expect(doc.nested[0]?.text).toBe('Person-2 said 0.7178670000000001 and 0.98765432');
    expect(doc.byPerson).toEqual({ 'anon:p1': 2, id1: 1, score: 3 });
    expect(doc.note).toBe('channel id1 and user p1, login p2');
    // Same keys in the same places, same value types.
    const shape = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(shape)
        : v !== null && typeof v === 'object'
          ? Object.values(v).map(shape)
          : typeof v;
    expect(shape(doc)).toEqual(shape(input));
    expect(Object.keys(doc)).toEqual(Object.keys(input));
  });
});
