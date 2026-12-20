import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  createMemoryRepository,
  createPersonRepository,
  createPromiseStateRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { listClosedPromises, listOpenPromises } from '../src/index.js';

describe('promise lists for the owner', () => {
  it('carry the run that made each promise, and list the recently closed and dropped ones', () => {
    const clock = createFakeClock('2026-12-20T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const memories = createMemoryRepository(db, { clock, ids });
    const persons = createPersonRepository(db, { clock });
    persons.ensure('discord:1', 'Morgan');
    const t = createTaint(privateTo('discord:1'));
    const w = (content: string, run: string) =>
      unwrap(
        memories.write(
          {
            kind: 'promise',
            personId: 'discord:1',
            content,
            sourceRefs: [{ type: 'run', id: run }],
          },
          t,
        ),
      ).id;
    const open = w('send the photos', 'R1');
    const kept = w('read the lyrics', 'R2');
    const dropped = w('the decree', 'R3');
    clock.advance(60_000);
    unwrap(memories.update(kept, { status: 'done' }, privateTo('discord:1'), t));
    clock.advance(60_000);
    unwrap(memories.update(dropped, { status: 'archived' }, privateTo('discord:1'), t));
    const states = createPromiseStateRepository(db, { clock });
    expect(listOpenPromises({ memories, persons, states }, clock.nowMs(), 3)).toMatchObject([
      { id: open, runId: 'R1', person: { name: 'Morgan' } },
    ]);
    expect(listClosedPromises({ memories, persons }, '2026-12-19T00:00:00.000Z')).toMatchObject([
      { id: dropped, status: 'dropped', runId: 'R3' },
      { id: kept, status: 'done', runId: 'R2' },
    ]);
  });
});
