import { PUBLIC, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { MORGAN, setup } from './helpers.js';

const page = {
  person: 'Morgan',
  who: 'My friend who builds synths at night.',
  topics: ['modular synths'],
  jokes: ['the cursed patch cable'],
  stories: ['Morgan is moving flats in January'],
  curious: ['whether the oscillator kit worked'],
  style: 'short messages, lots of teasing',
};

describe('person_page_update', () => {
  it('is a nightly tool: chat runs are never offered it', () => {
    const s = setup();
    expect(s.registry.definitions('chat').map((d) => d.name)).not.toContain('person_page_update');
    expect(s.registry.definitions('slow').map((d) => d.name)).toContain('person_page_update');
  });

  it('writes one page per person and compartment; a rewrite that drops an item is refused until it says why', async () => {
    const s = setup();
    const priv = s.dmCtx(MORGAN, { runKind: 'slow' });
    const first = await s.call('person_page_update', page, priv);
    expect(first.ok).toBe(true);
    // Dropping the story without a reason: refused, nothing changes.
    const lossy = await s.call('person_page_update', { ...page, stories: [] }, priv);
    expect(JSON.parse(lossy.content).error.code).toBe('page_loses_items');
    expect(lossy.content).toContain('Morgan is moving flats in January');
    // With the reason it goes through; the revision keeps why.
    const ok = await s.call(
      'person_page_update',
      {
        ...page,
        stories: [],
        removed: [{ item: 'Morgan is moving flats in January', reason: 'resolved', note: 'moved' }],
      },
      priv,
    );
    expect(ok.ok).toBe(true);
    const pages = s.memories.list(privateTo(MORGAN.id), { kinds: ['person_page'] });
    expect(pages).toHaveLength(1);
    expect(pages[0]?.content).not.toContain('moving flats');
    const revs = s.memories.history(pages[0]?.id ?? '', privateTo(MORGAN.id));
    expect(revs.at(-1)?.reason).toContain('"Morgan is moving flats in January" (resolved: moved)');
    // The public run writes a separate public page; the private one is not visible there.
    await s.call(
      'person_page_update',
      { ...page, stories: [] },
      s.ctx(PUBLIC, { runKind: 'slow' }),
    );
    expect(s.memories.list(PUBLIC, { kinds: ['person_page'] }).map((m) => m.visibility)).toEqual([
      PUBLIC,
    ]);
  });

  it('remember: an activity thread with its end; ends_at only for threads', async () => {
    const s = setup();
    const r = await s.call(
      'remember',
      {
        kind: 'thread',
        person: 'Morgan',
        content: 'Morgan is watching a movie',
        ends_at: '2026-12-31 22:30',
      },
      s.dmCtx(MORGAN),
    );
    expect(r.ok).toBe(true);
    const t = s.memories.list(privateTo(MORGAN.id), { kinds: ['thread'] })[0];
    expect(t?.endsAt).not.toBeNull();
    expect(Date.parse(t?.validUntil ?? '') - Date.parse(t?.endsAt ?? '')).toBe(86_400_000);
    const bad = await s.call(
      'remember',
      { kind: 'person_fact', person: 'Morgan', content: 'x', ends_at: '2026-12-31 22:30' },
      s.dmCtx(MORGAN),
    );
    expect(JSON.parse(bad.content).error.code).toBe('invalid_arguments');
  });
});
