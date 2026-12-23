import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createIdGenerator,
  createSystemClock,
  loadConfig,
  unwrap,
  type Config,
} from '@yuki/kernel';
import { createTalkAccessRepository, hashTalkSecret, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { talkCommand } from '../src/talk.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-talk-'));
  const cfg: Config = {
    ...c,
    paths: { ...c.paths, data_dir: dir },
    talk: { ...c.talk, discord_login: ['1000000000000000111'] },
  };
  const db = openDatabase(join(dir, 'yuki.db'));
  const clock = createSystemClock();
  unwrap(migrate(db, { clock }));
  const access = createTalkAccessRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const a = access.openSession({
    tokenHash: hashTalkSecret('tok-a'),
    personId: 'discord:1000000000000000111',
    personName: 'Taylor',
  });
  const b = access.openSession({
    tokenHash: hashTalkSecret('tok-b'),
    personId: 'discord:1000000000000000222',
    personName: 'Casey',
  });
  db.close();
  const lines: string[] = [];
  const run = (args: string[], opts: Parameters<typeof talkCommand>[3] = {}) =>
    talkCommand(cfg, args, (l) => lines.push(l), opts);
  return { run, lines, a, b };
}

describe('yukictl talk', () => {
  it('lists the sessions without tokens, says who may log in, and ends one', () => {
    const { run, lines, a, b } = setup();
    expect(run(['sessions'])).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('may log in: 1000000000000000111');
    expect(text).toContain(`${a.id}  Taylor`);
    expect(text).toMatch(new RegExp(`${b.id}  Casey .*no longer allowed`));
    expect(text).not.toContain('tok-a');
    lines.length = 0;
    expect(run(['revoke', a.id])).toBe(0);
    expect(lines).toEqual([`session ${a.id} ended`]);
  });

  it('answers in JSON for the web; refuses what does not fit', () => {
    const { run, lines, a } = setup();
    expect(run(['revoke', a.id], { json: true })).toBe(0);
    expect(JSON.parse(lines.at(-1) ?? '')).toEqual({ ok: true, action: 'revoke', id: a.id });
    expect(run(['revoke', 'NOPE'], { json: true })).toBe(1);
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'not_found' });
    expect(run(['revoke'], { json: true })).toBe(1);
    expect(run(['invite'])).toBe(2);
  });
});
