import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import {
  PUBLIC,
  createMemoryRepository,
  createNaploRepository,
  createPersonRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { memoryCommand, memoryForgetOutcomeSchema, memoryOutcomeSchema } from '../src/memory.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-memory-'));
  const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
  const clock = createFakeClock('2026-12-14T10:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const memories = createMemoryRepository(db, { clock, ids });
  createPersonRepository(db, { clock }).ensure('discord:1', 'Morgan');
  createPersonRepository(db, { clock }).ensure('discord:2', 'Taylor');
  const morgan = privateTo('discord:1');
  const fact = unwrap(
    memories.write(
      { kind: 'person_fact', personId: 'discord:1', content: 'Morgan plays guitar.' },
      createTaint(morgan),
    ),
  ).id;
  clock.advance(60_000);
  unwrap(
    memories.update(fact, { content: 'Morgan plays bass.' }, morgan, createTaint(morgan), {
      runId: 'R1',
      reason: 'corrected',
    }),
  );
  const lore = unwrap(
    memories.write({ kind: 'lore', content: 'The band plays on friday.' }, createTaint(PUBLIC)),
  ).id;
  const taylor = unwrap(
    memories.write(
      { kind: 'person_fact', personId: 'discord:2', content: 'Taylor plays in a band too.' },
      createTaint(privateTo('discord:2')),
    ),
  ).id;
  const lines: string[] = [];
  const deps = { clock, out: (l: string) => lines.push(l) };
  return { cfg, db, memories, morgan, fact, lore, taylor, lines, deps, clock };
}

describe('yukictl memory', () => {
  it('searches every compartment with labels, filtered by kind and person', () => {
    const s = setup();
    expect(memoryCommand(s.cfg, ['search', 'band'], { json: true }, s.deps)).toBe(0);
    const out = JSON.parse(s.lines[0] ?? '') as { items: { id: string; visibility: unknown }[] };
    expect(out.items.map((m) => m.id).sort()).toEqual([s.lore, s.taylor].sort());
    s.lines.length = 0;
    memoryCommand(s.cfg, ['search', 'plays'], { json: true, person: 'Morgan' }, s.deps);
    expect(JSON.parse(s.lines[0] ?? '')).toMatchObject({
      items: [{ id: s.fact, personName: 'Morgan', revisions: 1 }],
    });
    s.lines.length = 0;
    memoryCommand(s.cfg, ['search', 'plays'], { json: false, kind: 'lore' }, s.deps);
    expect(s.lines.join('\n')).toContain(s.lore);
    expect(s.lines.join('\n')).toContain('public');
    expect(memoryCommand(s.cfg, ['search', 'x'], { json: false, kind: 'nope' }, s.deps)).toBe(2);
    expect(memoryCommand(s.cfg, ['search'], { json: false }, s.deps)).toBe(2);
  });

  it('shows one memory with its revisions newest first', () => {
    const s = setup();
    expect(memoryCommand(s.cfg, ['show', s.fact], { json: true }, s.deps)).toBe(0);
    expect(JSON.parse(s.lines[0] ?? '')).toMatchObject({
      memory: { id: s.fact, content: 'Morgan plays bass.' },
      revisions: [{ rev: 1, content: 'Morgan plays guitar.', changedByRunId: 'R1' }],
    });
    s.lines.length = 0;
    memoryCommand(s.cfg, ['show', s.fact], { json: false }, s.deps);
    expect(s.lines.join('\n')).toContain('rev 1');
    expect(memoryCommand(s.cfg, ['show', 'NOPE'], { json: false }, s.deps)).toBe(1);
  });

  it('reverts to a revision as a new revision, keeps the label, and logs ids only', () => {
    const s = setup();
    expect(memoryCommand(s.cfg, ['revert', s.fact, '1'], { json: true }, s.deps)).toBe(0);
    expect(memoryOutcomeSchema.parse(JSON.parse(s.lines[0] ?? ''))).toEqual({
      ok: true,
      id: s.fact,
      rev: 1,
      revisions: 2,
    });
    expect(s.memories.get(s.fact, s.morgan)).toMatchObject({
      content: 'Morgan plays guitar.',
      visibility: s.morgan,
    });
    expect(s.memories.history(s.fact, s.morgan).at(-1)).toMatchObject({
      rev: 2,
      content: 'Morgan plays bass.',
      reason: 'reverted to rev 1 by the owner',
    });
    const log = createNaploRepository(s.db, { clock: s.clock }).query({}, 10);
    expect(log).toMatchObject([{ type: 'memory_reverted', category: 'memory' }]);
    expect(log[0]?.text).toContain(`memory ${s.fact}`);
    expect(log[0]?.text).toContain('rev 1');
    expect(log[0]?.text).not.toContain('guitar');
  });

  it('refuses an unknown memory or revision', () => {
    const s = setup();
    expect(memoryCommand(s.cfg, ['revert', 'NOPE', '1'], { json: true }, s.deps)).toBe(1);
    expect(JSON.parse(s.lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'unknown_memory' });
    expect(memoryCommand(s.cfg, ['revert', s.fact, '9'], { json: true }, s.deps)).toBe(1);
    expect(JSON.parse(s.lines.at(-1) ?? '')).toMatchObject({
      ok: false,
      code: 'unknown_revision',
    });
    expect(memoryCommand(s.cfg, ['revert', s.fact, 'x'], { json: true }, s.deps)).toBe(1);
    expect(memoryCommand(s.cfg, ['revert', s.fact], { json: true }, s.deps)).toBe(2);
    expect(createNaploRepository(s.db, { clock: s.clock }).query({}, 10)).toEqual([]);
  });

  it('forgets one entry for good like her forget tool, logs ids only, and refuses an unknown one', () => {
    const s = setup();
    expect(memoryCommand(s.cfg, ['forget', s.fact], { json: true }, s.deps)).toBe(0);
    expect(memoryForgetOutcomeSchema.parse(JSON.parse(s.lines.at(-1) ?? ''))).toMatchObject({
      ok: true,
      id: s.fact,
    });
    expect(s.memories.get(s.fact, s.morgan)).toBeUndefined();
    const row = s.db
      .prepare<[string], { content: string; status: string }>(
        'SELECT content, status FROM memories WHERE id = ?',
      )
      .get(s.fact);
    expect(row?.status).toBe('deleted');
    expect(row?.content).not.toContain('bass');
    const revisions = s.db
      .prepare<[string], { content: string }>(
        'SELECT content FROM memory_revisions WHERE memory_id = ?',
      )
      .all(s.fact);
    expect(revisions.some((r) => r.content.includes('guitar') || r.content.includes('bass'))).toBe(
      false,
    );
    // The others stay.
    expect(s.memories.get(s.taylor, privateTo('discord:2'))).toBeDefined();
    const log = createNaploRepository(s.db, { clock: s.clock }).query({}, 10);
    expect(log).toMatchObject([{ type: 'forgotten', category: 'memory' }]);
    expect(log[0]?.text).not.toContain('bass');
    expect(memoryCommand(s.cfg, ['forget', s.fact], { json: true }, s.deps)).toBe(1);
    expect(JSON.parse(s.lines.at(-1) ?? '')).toMatchObject({ ok: false, code: 'unknown_memory' });
  });
});
