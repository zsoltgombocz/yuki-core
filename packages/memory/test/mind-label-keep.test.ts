import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  createMemoryRepository,
  createMindStore,
  createPersonRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '../src/index.js';
import { MORGAN, TAYLOR } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world(upTo?: number) {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  let dir: string | undefined;
  if (upTo !== undefined) {
    dir = mkdtempSync(join(tmpdir(), 'yuki-label-'));
    dirs.push(dir);
    for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR))
      if (f.endsWith('.sql') && Number(f.slice(0, 4)) <= upTo)
        copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  }
  unwrap(migrate(db, { clock, ...(dir !== undefined ? { dir } : {}) }));
  const persons = createPersonRepository(db, { clock });
  persons.ensure(MORGAN, 'Morgan');
  persons.ensure(TAYLOR, 'Taylor');
  const memories = createMemoryRepository(db, { clock, ids });
  const w = memories.write(
    { kind: 'note', content: 'a note only Morgan may see' },
    createTaint(privateTo(MORGAN)),
  );
  if (!w.ok) throw new Error('seed');
  return { db, clock, ids, id: w.value.id };
}

const label = (db: ReturnType<typeof openDatabase>, id: string) =>
  JSON.parse(
    db
      .prepare<[string], { v: string }>('SELECT visibility_json AS v FROM mind_nodes WHERE id = ?')
      .get(id)?.v ?? 'null',
  ) as unknown;

describe('a mirrored label change that shares nobody', () => {
  it('keeps the node label and text (never an empty audience) and records label_kept', () => {
    const { db, clock, ids, id } = world();
    db.prepare('UPDATE memories SET visibility_json = ?, content = ? WHERE id = ?').run(
      JSON.stringify(privateTo(TAYLOR)),
      'TAYLOR-ONLY-CANARY text',
      id,
    );
    expect(label(db, id)).toEqual(privateTo(MORGAN));
    const node = createMindStore(db, { clock, ids }).get(id, privateTo(MORGAN));
    expect(node?.body).toBe('a note only Morgan may see');
    expect(JSON.stringify(node)).not.toContain('TAYLOR-ONLY-CANARY');
    expect(
      db
        .prepare("SELECT count(*) AS n FROM mind_events WHERE node_id = ? AND type = 'label_kept'")
        .get(id),
    ).toEqual({ n: 1 });
  });

  it('a change that shares someone still narrows the label', () => {
    const { db, id } = world();
    db.prepare('UPDATE memories SET visibility_json = ? WHERE id = ?').run(
      JSON.stringify(privateTo(MORGAN, TAYLOR)),
      id,
    );
    expect(label(db, id)).toEqual(privateTo(MORGAN));
  });

  it('repairs a label an earlier version already emptied', () => {
    const { db, id } = world(31);
    db.prepare('UPDATE memories SET visibility_json = ? WHERE id = ?').run(
      JSON.stringify(privateTo(TAYLOR)),
      id,
    );
    expect(label(db, id)).toEqual({ kind: 'private', audience: [] });
    unwrap(migrate(db, { clock: createFakeClock('2026-12-11T10:00:00Z') }));
    expect(label(db, id)).toEqual(privateTo(TAYLOR));
  });
});
