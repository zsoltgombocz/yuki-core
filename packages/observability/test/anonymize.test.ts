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
});
