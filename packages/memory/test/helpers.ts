import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  createMemoryRepository,
  createMessageRepository,
  createPersonRepository,
  createSessionRepository,
  migrate,
  openDatabase,
} from '../src/index.js';

export const MORGAN = 'discord:1000000000000000001';
export const TAYLOR = 'discord:222222222222222222';
export const TZ = 'Europe/Budapest';

export function setupDb() {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  return {
    clock,
    ids,
    db,
    memories: createMemoryRepository(db, { clock, ids }),
    persons: createPersonRepository(db, { clock }),
    sessions: createSessionRepository(db, { clock, ids, timezone: TZ }),
    messages: createMessageRepository(db, { clock, ids }),
  };
}
