import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createSystemClock, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { talkCommand } from '../src/talk.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-talk-'));
  const cfg: Config = {
    ...c,
    paths: { ...c.paths, data_dir: dir },
    talk: { ...c.talk, public_url: 'https://talk.example.org/' },
  };
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock: createSystemClock() }));
  db.close();
  const lines: string[] = [];
  const run = (args: string[], opts: Parameters<typeof talkCommand>[3] = {}) =>
    talkCommand(cfg, args, (l) => lines.push(l), opts);
  return { run, lines };
}

describe('yukictl talk', () => {
  it('makes an invite link once, lists it without the code and revokes it', () => {
    const { run, lines } = setup();
    expect(run(['invite'], { name: 'the book club', uses: '3' })).toBe(0);
    const link = lines.find((l) => l.startsWith('https://talk.example.org/i/')) ?? '';
    const code = link.slice('https://talk.example.org/i/'.length);
    expect(code.length).toBeGreaterThanOrEqual(40);
    lines.length = 0;
    expect(run(['invites'])).toBe(0);
    expect(lines.join('\n')).toContain('the book club  0/3 used');
    expect(lines.join('\n')).not.toContain(code);
    const id = lines[0]?.split(' ')[0] ?? '';
    lines.length = 0;
    expect(run(['revoke', id])).toBe(0);
    expect(lines).toEqual([`invite ${id} revoked`]);
  });

  it('takes a code hash from the web and answers in JSON; refuses what does not fit', () => {
    const { run, lines } = setup();
    expect(run(['invite'], { name: 'x', codeHash: 'b'.repeat(64), json: true, by: 'web' })).toBe(0);
    const o = JSON.parse(lines.at(-1) ?? '') as { ok: boolean; action: string; uses: number };
    expect(o).toMatchObject({ ok: true, action: 'invite', uses: 1 });
    expect(lines.join('\n')).not.toContain('/i/');
    expect(run(['invite'], { person: 'discord:404', json: true })).toBe(1);
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'unknown_person' });
    expect(run(['invite'], { json: true })).toBe(1);
    expect(run(['invite'], { name: 'x', codeHash: 'NOT-HEX', json: true })).toBe(1);
    expect(run(['revoke', 'NOPE'], { json: true })).toBe(1);
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'not_found' });
  });
});
