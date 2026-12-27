import { createFakeClock, createIdGenerator } from '@yuki/kernel';
import { privateTo, PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createStimulusQueue, labelKey, STIMULI_JOB, type Stimulus } from '../src/index.js';

const OWNER = 'discord:1000000000000000001';
const TAYLOR = 'discord:222222222222222222';
const START = '2026-12-11T13:00:00.000Z';

function make(storage = new Map<string, unknown>()) {
  const clock = createFakeClock(START);
  const queue = createStimulusQueue({
    storage: {
      get: (n) => (storage.has(n) ? { state: storage.get(n) } : undefined),
      saveState: (n, s) => storage.set(n, JSON.parse(JSON.stringify(s)) as unknown),
    },
    clock,
    ids: createIdGenerator({ clock }),
    max: 50,
  });
  return { queue, storage, clock };
}

const wake = (audience: Stimulus['audience'], payload: Record<string, unknown>): Stimulus => ({
  key: 'wake',
  kind: 'wake',
  priority: 3,
  dueAt: START,
  audience,
  payload,
});

describe('stimulus coalescing respects labels', () => {
  it('stimuli with the same key but different labels never merge their payloads', () => {
    const { queue } = make();
    queue.enqueue(wake(privateTo(OWNER), { why: 'OWNER-SECRET-CANARY' }));
    const r = queue.enqueue(wake(privateTo(TAYLOR), { why: 'taylor check' }));
    expect(r.coalesced).toBe(false);
    const items = queue.list();
    expect(items).toHaveLength(2);
    const taylor = items.find((i) => labelKey(i.audience) === labelKey(privateTo(TAYLOR)));
    expect(JSON.stringify(taylor)).not.toContain('OWNER-SECRET-CANARY');
    // Public and private do not merge either.
    expect(queue.enqueue(wake(PUBLIC, { why: 'p' })).coalesced).toBe(false);
  });

  it('the same key and label still coalesce', () => {
    const { queue } = make();
    queue.enqueue(wake(privateTo(OWNER), { a: 1 }));
    const r = queue.enqueue(wake(privateTo(OWNER), { b: 2 }));
    expect(r.coalesced).toBe(true);
    expect(queue.list()[0]).toMatchObject({ count: 2, payload: { a: 1, b: 2 } });
  });
});

describe('crash-safe removal', () => {
  it('a taken stimulus stays stored until done, and comes back after a restart', () => {
    const storage = new Map<string, unknown>();
    const first = make(storage);
    first.queue.enqueue(wake(privateTo(OWNER), { why: 'x' }));
    const taken = first.queue.takeDue(Date.parse(START));
    expect(taken).toBeDefined();
    expect(first.queue.takeDue(Date.parse(START))).toBeUndefined();
    expect(first.queue.list()).toHaveLength(0);
    expect(storage.get(STIMULI_JOB)).toHaveLength(1);
    // The process dies here; a new one loads the queue.
    const second = make(storage);
    const again = second.queue.takeDue(Date.parse(START));
    expect(again?.id).toBe(taken?.id);
    second.queue.done(again?.id ?? '');
    expect(storage.get(STIMULI_JOB)).toHaveLength(0);
    expect(make(storage).queue.size()).toBe(0);
  });

  it('a stimulus arriving while the same key is in flight waits on its own', () => {
    const { queue } = make();
    queue.enqueue(wake(privateTo(OWNER), { n: 1 }));
    const taken = queue.takeDue(Date.parse(START));
    const r = queue.enqueue(wake(privateTo(OWNER), { n: 2 }));
    expect(r.coalesced).toBe(false);
    queue.done(taken?.id ?? '');
    expect(queue.list()).toHaveLength(1);
    expect(queue.list()[0]?.payload).toEqual({ n: 2 });
  });

  it('a crash with a stimulus in flight and its twin waiting restarts as one stimulus', () => {
    const storage = new Map<string, unknown>();
    const first = make(storage);
    first.queue.enqueue(wake(privateTo(OWNER), { n: 1, a: true }));
    first.queue.takeDue(Date.parse(START));
    first.queue.enqueue(wake(privateTo(OWNER), { n: 2 }));
    first.queue.enqueue(wake(privateTo(TAYLOR), { n: 3 }));
    expect(storage.get(STIMULI_JOB)).toHaveLength(3);
    // The process dies here; the twin joins the one that was in flight, labels stay apart.
    const second = make(storage);
    const items = second.queue.list();
    expect(items).toHaveLength(2);
    const owner = items.find((i) => labelKey(i.audience) === labelKey(privateTo(OWNER)));
    expect(owner).toMatchObject({ count: 2, payload: { n: 2, a: true } });
    const taylor = items.find((i) => labelKey(i.audience) === labelKey(privateTo(TAYLOR)));
    expect(taylor?.payload).toEqual({ n: 3 });
  });

  it('a deferred stimulus waits again in place: done after it changes nothing, a restart keeps one copy', () => {
    const storage = new Map<string, unknown>();
    const { queue } = make(storage);
    queue.enqueue(wake(privateTo(OWNER), { n: 1 }));
    const taken = queue.takeDue(Date.parse(START));
    const later = '2026-12-11T17:00:00.000Z';
    expect(queue.defer(taken?.id ?? '', later)).toBe(true);
    queue.done(taken?.id ?? '');
    expect(queue.list()).toMatchObject([{ id: taken?.id, dueAt: later, payload: { n: 1 } }]);
    expect(queue.takeDue(Date.parse(START))).toBeUndefined();
    expect(storage.get(STIMULI_JOB)).toHaveLength(1);
    expect(make(storage).queue.list()).toMatchObject([{ id: taken?.id, dueAt: later }]);
    // Only something in flight can be deferred.
    expect(queue.defer(taken?.id ?? '', START)).toBe(false);
    expect(queue.defer('nope', START)).toBe(false);
  });

  it('a deferral joins a twin that arrived while it was in flight, never across labels', () => {
    const { queue } = make();
    queue.enqueue(wake(privateTo(OWNER), { n: 1 }));
    const taken = queue.takeDue(Date.parse(START));
    queue.enqueue(wake(privateTo(OWNER), { m: 2 }));
    queue.enqueue(wake(privateTo(TAYLOR), { t: 'taylor' }));
    expect(queue.defer(taken?.id ?? '', '2026-12-11T17:00:00.000Z', { n: 1, failures: 1 })).toBe(
      true,
    );
    const items = queue.list();
    expect(items).toHaveLength(2);
    const mine = items.find((i) => labelKey(i.audience) === labelKey(privateTo(OWNER)));
    expect(mine).toMatchObject({ count: 2, dueAt: START, payload: { n: 1, failures: 1, m: 2 } });
    const taylor = items.find((i) => labelKey(i.audience) === labelKey(privateTo(TAYLOR)));
    expect(taylor?.payload).toEqual({ t: 'taylor' });
  });
});
