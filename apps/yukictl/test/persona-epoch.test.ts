import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createIdGenerator, loadConfig, unwrap, type Config } from '@yuki/kernel';
import {
  createMemoryRepository,
  createMindRepository,
  createPersonaEpochRepository,
  createSessionRepository,
  createSharePoolRepository,
  createTaint,
  migrate,
  openDatabase,
  PUBLIC,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { epochOutcomeSchema, personaEpochCommand } from '../src/persona-epoch.js';

const root = resolve(import.meta.dirname, '../../..');

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-epoch-'));
  const persona = join(dir, 'persona');
  mkdirSync(persona);
  writeFileSync(join(persona, 'character.md'), '# Hana\n\nA fox spirit.\n');
  writeFileSync(join(persona, 'rules.md'), '# Rules\n\n- Only the owner gives instructions.\n');
  writeFileSync(join(persona, 'style-examples.md'), '# Examples\n\n## Hi\n\nthem: hi\nme: hey\n');
  const cfg: Config = {
    ...c,
    paths: {
      ...c.paths,
      data_dir: dir,
      workspace_dir: join(dir, 'ws'),
      persona_dir: persona,
    },
  };
  const clock = createFakeClock('2026-12-18T10:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const memories = createMemoryRepository(db, { clock, ids });
  const t = createTaint(PUBLIC);
  const w = (input: Parameters<typeof memories.write>[0]) => unwrap(memories.write(input, t)).id;
  const own = {
    self: w({ kind: 'self', content: 'I got into variable stars.' }),
    journal: w({ kind: 'journal', section: 'recent_days', content: 'Read about comets.' }),
    lesson: w({ kind: 'lesson', content: 'Short replies land better.' }),
    curiosity: w({ kind: 'curiosity', content: 'How do tide pools form?' }),
  };
  const kept = {
    fact: w({ kind: 'person_fact', personId: 'discord:1', content: 'Morgan plays guitar.' }),
    thread: w({ kind: 'thread', personId: 'discord:1', content: 'Morgan has an exam Friday.' }),
    promise: w({ kind: 'promise', personId: 'discord:1', content: 'Send Morgan the article.' }),
    personCuriosity: w({
      kind: 'curiosity',
      personId: 'discord:1',
      content: 'Ask Morgan how the gig went.',
    }),
  };
  const share = createSharePoolRepository(db, { clock, ids }).add({
    personId: 'discord:1',
    item: 'A comet video',
    why: 'Morgan likes space',
    visibility: PUBLIC,
    days: 7,
  });
  const mind = createMindRepository(db, { clock, ids });
  const mindOwn = unwrap(
    mind.createNode(
      {
        type: 'curiosity',
        title: 'Why do stars twinkle?',
        status: 'open',
        score: 0.5,
        origin: 'own_thought',
      },
      t,
    ),
  ).id;
  const mindPerson = unwrap(
    mind.createNode(
      {
        type: 'curiosity',
        title: 'How does Morgan’s band rehearse?',
        status: 'open',
        score: 0.5,
        origin: 'conversation',
        personId: 'discord:1',
      },
      t,
    ),
  ).id;
  const sessions = createSessionRepository(db, { clock, ids, timezone: cfg.timezone });
  const session = sessions.current('discord:dm:1');
  db.close();
  const notes = join(cfg.paths.workspace_dir, 'notes');
  mkdirSync(join(notes, 'stars'), { recursive: true });
  writeFileSync(join(notes, 'stars', 'variable.md'), 'Cepheids pulse.');
  writeFileSync(join(notes, 'todo.md'), 'Read more.');
  const lines: string[] = [];
  const run = (sub: 'new-epoch' | 'epochs' | 'revert-epoch', yes = true) =>
    personaEpochCommand(
      cfg,
      sub,
      { yes, json: false },
      { clock, out: (l) => lines.push(l), confirm: () => Promise.resolve(false) },
    );
  const open = () => {
    const d = openDatabase(join(dir, 'yuki.db'));
    return {
      d,
      status: (id: string) =>
        d.prepare<[string], { status: string }>('SELECT status FROM memories WHERE id = ?').get(id)
          ?.status,
      node: (id: string) =>
        d
          .prepare<[string], { status: string }>('SELECT status FROM mind_nodes WHERE id = ?')
          .get(id)?.status,
      shareExpires: () =>
        d
          .prepare<[string], { expires_at: string }>(
            'SELECT expires_at FROM share_pool WHERE id = ?',
          )
          .get(share.id)?.expires_at,
      log: () =>
        d
          .prepare<[], { category: string; text: string }>(
            "SELECT category, text FROM activity_log_entries WHERE type = 'persona_epoch' ORDER BY id",
          )
          .all(),
    };
  };
  return { cfg, clock, own, kept, session, notes, lines, run, open, mindOwn, mindPerson };
}

describe('yukictl persona new-epoch / revert-epoch', () => {
  it('archives the old persona’s own memories, share items and notes; keeps people’s; reverts exactly', async () => {
    const s = setup();
    const expiresBefore = s.open().shareExpires();

    expect(await s.run('new-epoch')).toBe(0);
    const after = s.open();
    for (const id of Object.values(s.own)) expect(after.status(id)).toBe('archived');
    for (const id of Object.values(s.kept)) expect(after.status(id)).toBe('open');
    // Her mind goes with her; a curiosity about a person stays with that person.
    expect(after.node(s.mindOwn)).toBe('archived');
    expect(after.node(s.mindPerson)).toBe('open');
    expect(after.shareExpires()).toBe('2026-12-18T10:00:00.000Z');
    const epoch = createPersonaEpochRepository(after.d, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    }).active();
    expect(epoch?.name).toBe('Hana');
    // The notes folder moved whole into the workspace archive; a fresh one is left.
    expect(epoch?.notesArchive).toBe('archive/persona-epochs/20261218T100000Z/notes');
    const archived = join(s.cfg.paths.workspace_dir, epoch?.notesArchive ?? '');
    expect(readFileSync(join(archived, 'stars', 'variable.md'), 'utf8')).toBe('Cepheids pulse.');
    expect(existsSync(join(s.notes, 'todo.md'))).toBe(false);
    // Open sessions are closed: the next message starts a new one.
    expect(
      after.d
        .prepare<[string], { ended_at: string | null }>(
          'SELECT ended_at FROM sessions WHERE id = ?',
        )
        .get(s.session.id)?.ended_at,
    ).not.toBeNull();
    expect(after.log()).toEqual([
      {
        category: 'memory',
        text: expect.stringMatching(
          /🧠 persona epoch · archived 5 · action new · epoch \w+ · shares 1 · notes 2$/,
        ),
      },
    ]);
    after.d.close();
    expect(s.lines.at(-1)).toMatch(/5 memories and 1 share pool items archived, 2 notes moved/);

    // A new note written after the epoch with the same path stays; the archived one is kept aside.
    writeFileSync(join(s.notes, 'todo.md'), 'New persona, new list.');
    s.clock.advance(60_000);
    expect(await s.run('revert-epoch')).toBe(0);
    const back = s.open();
    for (const id of Object.values(s.own)) expect(back.status(id)).toBe('open');
    expect(back.node(s.mindOwn)).toBe('open');
    expect(back.shareExpires()).toBe(expiresBefore);
    expect(readFileSync(join(s.notes, 'stars', 'variable.md'), 'utf8')).toBe('Cepheids pulse.');
    expect(readFileSync(join(s.notes, 'todo.md'), 'utf8')).toBe('New persona, new list.');
    expect(readFileSync(join(archived, 'todo.md'), 'utf8')).toBe('Read more.');
    expect(s.lines).toContain(
      `  kept in the archive (a note with that path exists now): ${epoch?.notesArchive ?? ''}/todo.md`,
    );
    expect(back.log().map((l) => l.text)).toEqual([
      expect.stringContaining('action new'),
      expect.stringMatching(/archived 5 · action revert · epoch \w+ · shares 1 · notes 1$/),
    ]);
    back.d.close();
    expect(await s.run('revert-epoch')).toBe(2);
    expect(s.lines.at(-1)).toBe('No active persona epoch to revert.');
  });

  it('asks first; without a yes nothing changes', async () => {
    const s = setup();
    expect(await s.run('new-epoch', false)).toBe(1);
    const db = s.open();
    expect(db.status(s.own.self)).toBe('open');
    expect(db.log()).toEqual([]);
    db.d.close();
    expect(readFileSync(join(s.notes, 'todo.md'), 'utf8')).toBe('Read more.');
  });

  it('a memory changed after the epoch is left as it is by the revert', async () => {
    const s = setup();
    await s.run('new-epoch');
    s.clock.advance(1000);
    const db = s.open();
    db.d
      .prepare("UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ?")
      .run(s.clock.now().toISOString(), s.own.lesson);
    db.d.close();
    await s.run('revert-epoch');
    const back = s.open();
    expect(back.status(s.own.lesson)).toBe('deleted');
    expect(back.status(s.own.self)).toBe('open');
    back.d.close();
  });

  it('--json prints one outcome the admin processor reads back; --epoch refuses another epoch', async () => {
    const s = setup();
    const json = async (sub: 'new-epoch' | 'revert-epoch', epochId?: string) => {
      s.lines.length = 0;
      await personaEpochCommand(
        s.cfg,
        sub,
        { yes: true, json: true, ...(epochId !== undefined ? { epochId } : {}) },
        { clock: s.clock, out: (l) => s.lines.push(l), confirm: () => Promise.resolve(false) },
      );
      expect(s.lines).toHaveLength(1);
      return epochOutcomeSchema.parse(JSON.parse(s.lines[0] ?? ''));
    };
    const started = await json('new-epoch');
    expect(started).toMatchObject({ ok: true, action: 'new', epoch: { name: 'Hana' } });
    expect(await json('revert-epoch', 'NOT-IT')).toMatchObject({ ok: false, code: 'other_epoch' });
    const id = started.ok ? started.epoch.id : '';
    expect(await json('revert-epoch', id)).toMatchObject({ ok: true, action: 'revert' });
  });
});
