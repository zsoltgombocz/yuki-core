import { createNullLogger } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  createEventBus,
  createInMemoryEventStore,
  validateEvent,
  type YukiEvent,
} from '../src/index.js';
import { makeFactory, validDrafts } from './fixtures.js';

function setup() {
  const f = makeFactory();
  const store = createInMemoryEventStore();
  const bus = createEventBus({ store, logger: createNullLogger() });
  const message = (text: string) => f.make({ ...validDrafts(f.ids()).message, text });
  return { ...f, store, bus, message };
}

describe('EventBus', () => {
  it('rejects invalid events with a reason and stores nothing', () => {
    const { bus, store } = setup();
    const r = bus.publish({ kind: 'message' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/invalid event/);
    expect(store.all()).toHaveLength(0);
  });

  it('persists events before handlers run', async () => {
    const { bus, store, message } = setup();
    const seenInStore: boolean[] = [];
    bus.subscribe('probe', (e) => {
      seenInStore.push(store.get(e.id) !== undefined);
      return undefined;
    });
    const r = bus.publish(message('hi'));
    await bus.drain();
    expect(seenInStore).toEqual([true]);
    expect(r.ok && store.get(r.value.id)?.status).toBe('done');
  });

  it('keeps an event stored with status failed when a handler throws', async () => {
    const { bus, store, message } = setup();
    bus.subscribe('boom', () => {
      throw new Error('handler exploded');
    });
    const r = bus.publish(message('hi'));
    await bus.drain();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(store.get(r.value.id)).toMatchObject({
      status: 'failed',
      statusReason: 'boom: handler exploded',
    });
  });

  it('delivers to each subscriber in publish order, filtered by kind', async () => {
    const { bus, message, make, ids } = setup();
    const a: string[] = [];
    const b: string[] = [];
    bus.subscribe('a', (e) => {
      a.push(e.text ?? e.kind);
      return undefined;
    });
    bus.subscribe(
      'b',
      (e) => {
        b.push(e.kind);
        return undefined;
      },
      { kinds: ['system'] },
    );
    bus.publish(message('one'));
    bus.publish(make(validDrafts(ids()).system));
    bus.publish(message('two'));
    await bus.drain();
    expect(a).toEqual(['one', 'system', 'two']);
    expect(b).toEqual(['system']);
  });

  it('processes the same event id once', async () => {
    const { bus, message } = setup();
    const seen: string[] = [];
    bus.subscribe('slow', async (e) => {
      await Promise.resolve();
      seen.push(e.id);
      return { status: 'deferred' };
    });
    const input = message('hi');
    bus.publish(input);
    bus.publish(input);
    await bus.drain();
    bus.publish(input);
    await bus.drain();
    expect(seen).toHaveLength(1);
  });

  it('refuses to re-run an event that already reached a terminal status', async () => {
    const { bus, message } = setup();
    let count = 0;
    bus.subscribe('count', () => {
      count++;
      return undefined;
    });
    const input = message('hi');
    bus.publish(input);
    await bus.drain();
    const again = bus.publish(input);
    await bus.drain();
    expect(count).toBe(1);
    expect(again.ok ? '' : again.error.code).toBe('event_duplicate_terminal');
  });

  it('keeps deferred events open until settled, with explicit statuses honored', async () => {
    const { bus, store, message } = setup();
    bus.subscribe('orchestrator', (e) =>
      e.text === 'later'
        ? { status: 'deferred' }
        : { status: 'ignored_not_allowed', reason: 'not allowed' },
    );
    const later = bus.publish(message('later'));
    const ignored = bus.publish(message('stranger'));
    await bus.drain();
    if (!later.ok || !ignored.ok) throw new Error('publish failed');
    expect(store.get(later.value.id)?.status).toBe('dispatched');
    expect(store.get(ignored.value.id)).toMatchObject({
      status: 'ignored_not_allowed',
      statusReason: 'not allowed',
    });
    bus.settle(later.value.id, 'done');
    expect(store.get(later.value.id)?.status).toBe('done');
  });

  it('a settle during handling wins over the handler result', async () => {
    const { bus, store, message } = setup();
    bus.subscribe('orchestrator', (e) => {
      bus.settle(e.id, 'expired', 'too old');
      return { status: 'deferred' };
    });
    const r = bus.publish(message('x'));
    await bus.drain();
    expect(r.ok && store.get(r.value.id)?.status).toBe('expired');
  });

  describe('replay', () => {
    it('delivers only non-terminal events, in order, to replay subscribers', async () => {
      const { store, message, clock } = setup();
      const events: YukiEvent[] = [];
      for (const text of ['first', 'second', 'third', 'fourth']) {
        const v = validateEvent(message(text));
        if (!v.ok) throw new Error(v.error.message);
        events.push(v.value);
        clock.advance(1000);
      }
      const [first, second, third, fourth] = events as [YukiEvent, YukiEvent, YukiEvent, YukiEvent];
      // stored out of order, as could happen across restarts
      for (const e of [third, first, fourth, second]) store.append(e);
      store.setStatus(second.id, 'done');
      store.setStatus(fourth.id, 'failed', 'x');
      store.setStatus(third.id, 'dispatched');

      const bus = createEventBus({ store, logger: createNullLogger() });
      const replayed: string[] = [];
      const live: string[] = [];
      bus.subscribe(
        'orchestrator',
        (e, ctx) => {
          (ctx.replay ? replayed : live).push(e.text ?? '');
          return { status: 'deferred' };
        },
        { replay: true },
      );
      bus.subscribe('activity-log', (e) => {
        live.push(`activity-log:${e.text ?? ''}`);
        return undefined;
      });

      expect(await bus.replay()).toBe(2);
      expect(replayed).toEqual(['first', 'third']);
      expect(live).toEqual([]);
    });

    it('does not process an event twice when it is replayed and published again', async () => {
      const { store, message } = setup();
      const v = validateEvent(message('once'));
      if (!v.ok) throw new Error(v.error.message);
      store.append(v.value);
      const bus = createEventBus({ store, logger: createNullLogger() });
      let count = 0;
      bus.subscribe(
        'orchestrator',
        () => {
          count++;
          return { status: 'deferred' };
        },
        { replay: true },
      );
      await bus.replay();
      bus.publish(v.value);
      await bus.drain();
      expect(count).toBe(1);
    });
  });
});
