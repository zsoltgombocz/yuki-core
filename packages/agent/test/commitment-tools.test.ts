import { unwrap } from '@yuki/kernel';
import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { MORGAN, TAYLOR, setup } from './helpers.js';

const M = privateTo(MORGAN.id);
const T = privateTo(TAYLOR.id);

describe('commitment tools', () => {
  it('a background run finishes a commitment: the work is kept, linked and handed over later', async () => {
    const s = setup();
    const c = unwrap(
      s.mind.commit({ personId: MORGAN.id, what: 'a list of sci-fi books' }, createTaint(M)),
    );
    const r = await s.call(
      'commitment_fulfil',
      { id: `[${c.id}]`, title: 'Ten sci-fi books', body: '1. Solaris 2. Dune' },
      s.ctx(M, { runKind: 'slow', subject: MORGAN }),
    );
    expect(r.ok).toBe(true);
    expect(r.content).toContain('handed over');
    const now = s.mind.personNow(MORGAN.id, M, s.clock.nowMs());
    expect(now.commitments.find((x) => x.id === c.id)).toMatchObject({ status: 'fulfilled' });
    expect(now.deliverables).toHaveLength(1);
    expect(now.deliverables[0]).toMatchObject({
      title: 'Ten sci-fi books',
      body: '1. Solaris 2. Dune',
      status: 'ready',
      visibility: M,
    });
    expect(now.edges).toContainEqual({
      fromId: now.deliverables[0]?.id,
      toId: c.id,
      kind: 'fulfils',
    });
    // Done twice is harmless.
    const again = await s.call(
      'commitment_fulfil',
      { id: c.id, title: 'x', body: 'y' },
      s.ctx(M, { runKind: 'slow' }),
    );
    expect(again.content).toContain('already done');
  });

  it('in chat only the owner gets it on the spot (given in the reply); with anyone else it is refused', async () => {
    const s = setup();
    const own = unwrap(s.mind.commit({ personId: MORGAN.id, what: 'a haiku' }, createTaint(M)));
    const r = await s.call(
      'commitment_fulfil',
      { id: own.id, title: 'Haiku', body: 'old pond' },
      s.dmCtx(),
    );
    expect(r.content).toContain('given in this reply');
    const d = s.mind.personNow(MORGAN.id, M, s.clock.nowMs()).deliverables[0];
    expect(d).toMatchObject({ status: 'delivered' });
    expect(d?.deliveredAt).not.toBeNull();
    const theirs = unwrap(s.mind.commit({ personId: TAYLOR.id, what: 'a poem' }, createTaint(T)));
    const refused = await s.call(
      'commitment_fulfil',
      { id: theirs.id, title: 'Poem', body: 'roses' },
      s.dmCtx(TAYLOR),
    );
    expect(refused.content).toContain('not_allowed');
    // Another compartment's promise is not even found.
    const hidden = await s.call(
      'commitment_fulfil',
      { id: theirs.id, title: 'x', body: 'y' },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(hidden.content).toContain('not_found');
  });

  it('promise_add tells the loop; promise_done with a result keeps the work and closes the promise row', async () => {
    const s = setup();
    const added = await s.call(
      'promise_add',
      { what: 'find three cafés near the station' },
      s.dmCtx(),
    );
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    expect(s.committed).toEqual([{ id, personId: MORGAN.id }]);
    // Waiting on someone else: nothing to start yet.
    await s.call(
      'promise_add',
      { what: 'send the photos once you mail them', waiting_on_other: true },
      s.dmCtx(),
    );
    expect(s.committed).toHaveLength(1);
    const done = await s.call(
      'promise_done',
      { id, title: 'Three cafés', result: 'Café A, Café B, Café C' },
      s.ctx(M, { runKind: 'slow' }),
    );
    expect(done.ok).toBe(true);
    expect(s.memories.get(id, M)?.status).toBe('done');
    const now = s.mind.personNow(MORGAN.id, M, s.clock.nowMs());
    expect(now.commitments.find((c) => c.id === id)).toMatchObject({ status: 'fulfilled' });
    expect(now.deliverables.map((d) => d.body)).toEqual(['Café A, Café B, Café C']);
  });

  it('promise_done without a result closes as before', async () => {
    const s = setup();
    const added = await s.call('promise_add', { what: 'read the lyrics' }, s.dmCtx());
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    await s.call('promise_done', { id }, s.dmCtx(TAYLOR));
    await s.call('promise_done', { id }, s.dmCtx());
    expect(s.memories.get(id, M)?.status).toBe('done');
    expect(s.mind.personNow(MORGAN.id, M, s.clock.nowMs()).deliverables).toEqual([]);
  });

  it('commitment_update moves a promise to in progress or waiting (an older promise row follows)', async () => {
    const s = setup();
    const c = unwrap(s.mind.commit({ personId: MORGAN.id, what: 'plan the trip' }, createTaint(M)));
    const slow = s.ctx(M, { runKind: 'slow' });
    await s.call('commitment_update', { id: c.id, status: 'in_progress' }, slow);
    expect(s.mind.get(c.id, M)?.status).toBe('in_progress');
    await s.call('commitment_update', { id: c.id, status: 'waiting', note: 'the dates' }, slow);
    expect(s.mind.get(c.id, M)?.status).toBe('waiting');
    const added = await s.call('promise_add', { what: 'pick a film for friday' }, s.dmCtx());
    const id = /\((\w+)\)/.exec(added.content)?.[1] ?? '';
    await s.call('commitment_update', { id, status: 'waiting' }, slow);
    expect(s.mind.get(id, M)?.status).toBe('waiting');
    await s.call('commitment_update', { id, status: 'in_progress' }, slow);
    expect(s.mind.get(id, M)?.status).toBe('in_progress');
  });
});
