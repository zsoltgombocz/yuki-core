import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import {
  PUBLIC,
  createMemoryRepository,
  createProposalRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { proposalsCommand } from '../src/proposals.js';
import { selfCommand } from '../src/self.js';

const root = resolve(import.meta.dirname, '../../..');

function setup(): { cfg: Config; persona: string; propose: (diff: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), 'proposals-'));
  const persona = join(dir, 'persona');
  mkdirSync(persona);
  writeFileSync(join(persona, 'rules.md'), '1. Be honest.\n\n2. Be kind.\n');
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const cfg = { ...c, paths: { ...c.paths, data_dir: dir, persona_dir: persona } };
  const clock = createFakeClock('2026-12-13T10:00:00Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
  memories.write({ kind: 'self', content: 'I got into variable stars.' }, createTaint(PUBLIC));
  memories.write(
    { kind: 'self', content: 'I like being teased.' },
    createTaint(privateTo('discord:1')),
  );
  db.close();
  return {
    cfg,
    persona,
    propose: (diff) => {
      const d = openDatabase(join(dir, 'yuki.db'));
      const id = createProposalRepository(d, { clock, ids: createIdGenerator({ clock }) }).create({
        target: 'rules',
        diff,
        reason: 'kinder',
      }).id;
      d.close();
      return id;
    },
  };
}

const run = (cfg: Config, args: string[]): { code: number; lines: string[] } => {
  const lines: string[] = [];
  const code = proposalsCommand(cfg, args, (l) => lines.push(l));
  return { code, lines };
};

describe('yukictl proposals', () => {
  it('lists and shows open proposals; nothing changes until the owner applies one', () => {
    const s = setup();
    const id = s.propose(
      JSON.stringify({ edits: [{ find: 'Be kind.', replace: 'Be kind, also to myself.' }] }),
    );
    expect(run(s.cfg, ['list']).lines).toEqual([
      expect.stringMatching(
        new RegExp(`^${id}  rules  1 edit\\(s\\)  \\(2026-12-13 10:00\\)  kinder$`),
      ),
    ]);
    expect(run(s.cfg, ['show', id]).lines).toEqual(
      expect.arrayContaining(['--- edit 1', '- Be kind.', '+ Be kind, also to myself.']),
    );
    expect(readFileSync(join(s.persona, 'rules.md'), 'utf8')).toBe(
      '1. Be honest.\n\n2. Be kind.\n',
    );

    // The server's two-step apply: render as yuki, then mark-applied after root installs it.
    const r = run(s.cfg, ['render', id]);
    expect(r).toEqual({ code: 0, lines: ['rules'] });
    expect(readFileSync(join(s.cfg.paths.data_dir, 'proposals', `${id}.new`), 'utf8')).toBe(
      '1. Be honest.\n\n2. Be kind, also to myself.\n',
    );
    expect(readFileSync(join(s.persona, 'rules.md'), 'utf8')).toBe(
      '1. Be honest.\n\n2. Be kind.\n',
    );
    expect(run(s.cfg, ['mark-applied', id]).code).toBe(0);
    expect(run(s.cfg, ['list']).lines).toEqual(['no open proposals']);
    expect(run(s.cfg, ['render', id]).lines).toEqual([`${id}: already applied`]);
  });

  it('apply (development) writes the file; a stale edit or free text is refused; reject closes it', () => {
    const s = setup();
    const good = s.propose(
      JSON.stringify({ edits: [{ find: '', replace: '3. Admit mistakes.' }] }),
    );
    const stale = s.propose(JSON.stringify({ edits: [{ find: 'Be rude.', replace: 'x' }] }));
    const free = s.propose('+ be kind');
    expect(run(s.cfg, ['apply', good]).code).toBe(0);
    expect(readFileSync(join(s.persona, 'rules.md'), 'utf8')).toBe(
      '1. Be honest.\n\n2. Be kind.\n\n3. Admit mistakes.\n',
    );
    expect(run(s.cfg, ['apply', stale])).toEqual({
      code: 1,
      lines: [`${stale}: text not found in the file: "Be rude."`],
    });
    expect(run(s.cfg, ['apply', free]).lines[0]).toMatch(/free text: edit the file by hand/);
    expect(run(s.cfg, ['reject', stale, free]).lines).toEqual([
      `${stale}: rejected`,
      `${free}: rejected`,
    ]);
    expect(existsSync(join(s.cfg.paths.data_dir, 'proposals', `${stale}.new`))).toBe(false);
  });
});

describe('yukictl self', () => {
  it('lists what Yuki learned about herself with each entry’s visibility (owner tool)', () => {
    const s = setup();
    const lines: string[] = [];
    expect(selfCommand(s.cfg, (l) => lines.push(l))).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).toMatch(/public {2}I got into variable stars\./);
    expect(lines.join('\n')).toMatch(/private {2}I like being teased\./);
  });
});
