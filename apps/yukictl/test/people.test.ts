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
  createTalkAccessRepository,
  createTalkApplicantRepository,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { peopleCommand, peopleOutcomeSchema } from '../src/people.js';

const root = resolve(import.meta.dirname, '../../..');
const TAYLOR = 'discord:1000000000000000222';

function setup() {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-people-'));
  const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
  const clock = createFakeClock('2026-12-31T10:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const persons = createPersonRepository(db, { clock });
  persons.ensure(TAYLOR, 'Taylor');
  persons.ensure(cfg.owner.person_id, 'Owner');
  const memories = createMemoryRepository(db, { clock, ids });
  const write = (content: string, v: Parameters<typeof createTaint>[0]): string =>
    unwrap(memories.write({ kind: 'person_fact', personId: TAYLOR, content }, createTaint(v))).id;
  const own = write('Taylor keeps a secret garden.', privateTo(TAYLOR));
  const shared = write(
    'Taylor and the owner planned a trip.',
    privateTo(TAYLOR, cfg.owner.person_id),
  );
  const open = write('Taylor plays in the server band.', PUBLIC);
  const applicants = createTalkApplicantRepository(db, { clock });
  unwrap(
    applicants.apply({
      personId: TAYLOR,
      discordName: 'Taylor',
      email: null,
      adultConfirmed: true,
    }),
  );
  unwrap(applicants.decide(TAYLOR, 'approve'));
  const access = createTalkAccessRepository(db, { clock, ids });
  access.openSession({ tokenHash: 'a'.repeat(64), personId: TAYLOR, personName: 'Taylor' });
  const lines: string[] = [];
  const deps = { clock, out: (l: string) => lines.push(l) };
  return { cfg, db, clock, memories, persons, applicants, access, own, shared, open, lines, deps };
}

const last = (lines: string[]) => peopleOutcomeSchema.parse(JSON.parse(lines.at(-1) ?? ''));

describe('yukictl people', () => {
  it('renames a person and logs only the id', () => {
    const s = setup();
    expect(
      peopleCommand(s.cfg, ['rename', TAYLOR], { json: true, name: '  Tay \n lor ' }, s.deps),
    ).toBe(0);
    expect(last(s.lines)).toEqual({ ok: true, action: 'rename', id: TAYLOR, name: 'Tay lor' });
    expect(s.persons.get(TAYLOR)?.displayName).toBe('Tay lor');
    const log = createNaploRepository(s.db, { clock: s.clock }).query({}, 10);
    expect(log).toMatchObject([{ type: 'person_renamed', category: 'memory' }]);
    expect(log[0]?.text).not.toContain('Tay lor');
    expect(peopleCommand(s.cfg, ['rename', TAYLOR], { json: true, name: '   ' }, s.deps)).toBe(1);
    expect(last(s.lines)).toMatchObject({ ok: false, code: 'invalid' });
    expect(peopleCommand(s.cfg, ['rename', 'discord:9'], { json: true, name: 'X' }, s.deps)).toBe(
      1,
    );
    expect(last(s.lines)).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('forgets what is private to them alone, their sessions and request; anything shared stays', () => {
    const s = setup();
    expect(peopleCommand(s.cfg, ['forget', TAYLOR], { json: true, confirm: 'Tay' }, s.deps)).toBe(
      1,
    );
    expect(last(s.lines)).toMatchObject({ ok: false, code: 'name_mismatch' });
    expect(
      peopleCommand(s.cfg, ['forget', TAYLOR], { json: true, confirm: 'Taylor' }, s.deps),
    ).toBe(0);
    expect(last(s.lines)).toMatchObject({ ok: true, action: 'forget', memories: 1, sessions: 1 });
    const status = (id: string) =>
      s.db
        .prepare<[string], { status: string; content: string }>(
          'SELECT status, content FROM memories WHERE id = ?',
        )
        .get(id);
    expect(status(s.own)?.status).toBe('deleted');
    expect(status(s.own)?.content).not.toContain('garden');
    // Shared with the owner, or public: not theirs alone, so it stays.
    expect(status(s.shared)).toMatchObject({ content: 'Taylor and the owner planned a trip.' });
    expect(status(s.open)).toMatchObject({ content: 'Taylor plays in the server band.' });
    expect(s.applicants.get(TAYLOR)).toBeUndefined();
    expect(s.access.sessions().every((x) => x.revokedAt !== null)).toBe(true);
    const log = createNaploRepository(s.db, { clock: s.clock }).query({}, 10);
    expect(log).toMatchObject([{ type: 'person_forgotten', category: 'memory' }]);
    expect(log[0]?.text).not.toContain('garden');
  });

  it('never forgets the owner, and refuses a bad id or a missing subcommand', () => {
    const s = setup();
    expect(
      peopleCommand(
        s.cfg,
        ['forget', s.cfg.owner.person_id],
        { json: true, confirm: 'Owner' },
        s.deps,
      ),
    ).toBe(1);
    expect(last(s.lines)).toMatchObject({ ok: false, code: 'owner' });
    expect(peopleCommand(s.cfg, ['rename', '--json'], { json: true, name: 'x' }, s.deps)).toBe(1);
    expect(last(s.lines)).toMatchObject({ ok: false, code: 'invalid' });
    expect(peopleCommand(s.cfg, ['merge', TAYLOR], { json: true }, s.deps)).toBe(2);
  });
});
