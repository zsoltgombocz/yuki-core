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
import {
  createMemoryRepository,
  createMergeProposalRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { mergesCommand } from '../src/merges.js';

const root = resolve(import.meta.dirname, '../../..');

describe('yukictl merges', () => {
  it('lists open proposals with both contents, applies and rejects them', () => {
    const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
    const dir = mkdtempSync(join(tmpdir(), 'yukictl-merges-'));
    const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
    const clock = createSystemClock();
    const db = openDatabase(join(dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const memories = createMemoryRepository(db, { clock, ids });
    const proposals = createMergeProposalRepository(db, { clock, ids });
    const priv = privateTo('discord:1');
    const t = createTaint(priv);
    const w = (content: string) =>
      unwrap(memories.write({ kind: 'person_fact', content, personId: 'discord:1' }, t)).id;
    const a = w('Starts work at 7:30.');
    const b = w('Starts work at 7:30!');
    const x = w('Plays guitar.');
    const y = w('Plays guitar!');
    const p1 = proposals.propose({
      kind: 'person_fact',
      targetId: a,
      sourceId: b,
      similarity: 0.95,
      visibility: priv,
    });
    const p2 = proposals.propose({
      kind: 'person_fact',
      targetId: x,
      sourceId: y,
      similarity: 0.9,
      visibility: priv,
    });
    db.close();
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    expect(mergesCommand(cfg, ['list'], out)).toBe(0);
    expect(lines.join('\n')).toContain('similarity 0.950');
    expect(lines.join('\n')).toContain('Starts work at 7:30!');
    lines.length = 0;
    expect(mergesCommand(cfg, ['apply', p1?.id ?? ''], out)).toBe(0);
    expect(lines[0]).toContain(`merged ${b} into ${a}`);
    expect(mergesCommand(cfg, ['reject', p2?.id ?? ''], out)).toBe(0);
    lines.length = 0;
    mergesCommand(cfg, ['list'], out);
    expect(lines).toEqual(['no open merge proposals']);
    expect(mergesCommand(cfg, ['apply'], () => undefined)).toBe(2);
    // --json: one outcome line for the web's admin request.
    lines.length = 0;
    expect(mergesCommand(cfg, ['apply', p2?.id ?? ''], out, { json: true })).toBe(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ ok: false, code: 'failed' });
    lines.length = 0;
    expect(mergesCommand(cfg, ['reject', 'NOPE'], out, { json: true })).toBe(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      ok: false,
      code: 'unknown_merge',
      message: 'no proposal NOPE',
    });
  });

  it('--json applies one proposal and says what it merged', () => {
    const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
    const dir = mkdtempSync(join(tmpdir(), 'yukictl-merges-'));
    const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
    const clock = createSystemClock();
    const db = openDatabase(join(dir, 'yuki.db'));
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const memories = createMemoryRepository(db, { clock, ids });
    const proposals = createMergeProposalRepository(db, { clock, ids });
    const t = createTaint(privateTo('discord:1'));
    const w = (content: string) =>
      unwrap(memories.write({ kind: 'person_fact', content, personId: 'discord:1' }, t)).id;
    const a = w('Likes tea.');
    const b = w('Likes tea!');
    const p = proposals.propose({
      kind: 'person_fact',
      targetId: a,
      sourceId: b,
      similarity: 0.97,
      visibility: privateTo('discord:1'),
    });
    db.close();
    const lines: string[] = [];
    expect(mergesCommand(cfg, ['apply', p?.id ?? ''], (l) => lines.push(l), { json: true })).toBe(
      0,
    );
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      ok: true,
      id: p?.id,
      action: 'apply',
      targetId: a,
      sourceId: b,
    });
  });
});
