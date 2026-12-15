import { createNullLogger } from '@yuki/kernel';
import { createEventBus, createEventFactory } from '@yuki/events';
import { describe, expect, it } from 'vitest';
import { createSqliteEventStore } from '../src/index.js';
import { MORGAN, setupDb } from './helpers.js';

describe('SQLite event store', () => {
  it('persists events write-ahead and replays non-terminal ones after a restart', async () => {
    const { db, clock, ids } = setupDb();
    const factory = createEventFactory({ clock, ids, timezone: 'Europe/Budapest' });
    const store = createSqliteEventStore(db);
    const bus1 = createEventBus({ store, logger: createNullLogger() });
    bus1.subscribe(
      'orchestrator',
      (e) => (e.text === 'answered' ? undefined : { status: 'deferred' }),
      {
        replay: true,
      },
    );
    bus1.subscribe('crash', (e) => {
      if (e.text === 'poison') throw new Error('bad');
      return undefined;
    });
    const make = (text: string) =>
      factory.make({
        kind: 'message',
        source: 'discord_dm',
        channel: 'discord:dm:1000000000000000001',
        person: { id: MORGAN, name: 'Morgan' },
        text,
        addressed: true,
        visibility: { kind: 'private', audience: [MORGAN] },
        meta: { platformMessageId: '1' },
      });
    for (const t of ['answered', 'pending one', 'poison', 'pending two']) {
      bus1.publish(make(t));
      clock.advance(10);
    }
    await bus1.drain();

    // restart: a new bus over the same database
    const bus2 = createEventBus({ store: createSqliteEventStore(db), logger: createNullLogger() });
    const replayed: string[] = [];
    bus2.subscribe(
      'orchestrator',
      (e) => {
        replayed.push(e.text ?? '');
        return { status: 'deferred' };
      },
      { replay: true },
    );
    expect(await bus2.replay()).toBe(2);
    expect(replayed).toEqual(['pending one', 'pending two']);
  });

  it('round-trips the full event', () => {
    const { db, clock, ids } = setupDb();
    const store = createSqliteEventStore(db);
    const factory = createEventFactory({ clock, ids, timezone: 'Europe/Budapest' });
    const bus = createEventBus({ store, logger: createNullLogger() });
    const r = bus.publish(
      factory.make({
        kind: 'proactive_request',
        source: 'internal',
        channel: 'internal:slowloop',
        addressed: false,
        visibility: { kind: 'private', audience: [MORGAN] },
        meta: { person: MORGAN, reason: 'bed', origin: 'requested', requested_by: MORGAN },
      }),
    );
    if (!r.ok) throw new Error(r.error.message);
    expect(store.get(r.value.id)?.event).toEqual(r.value);
  });
});
