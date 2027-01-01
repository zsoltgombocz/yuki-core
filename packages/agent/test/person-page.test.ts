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
    // The refusal teaches the fix: how many of which list, and what to do with them.
    expect(lossy.content).toContain('1 item(s) of your page would be lost (stories 1)');
    expect(lossy.content).toContain('list it in removed with reason resolved or faded');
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

  it('a list item sent as an object is refused with the expected shape and an example', async () => {
    const s = setup();
    const bad = await s.call(
      'person_page_update',
      { ...page, stories: [{ title: 'moving', text: 'Morgan is moving flats' }] },
      s.dmCtx(MORGAN, { runKind: 'slow' }),
    );
    const e = JSON.parse(bad.content).error;
    expect(e.code).toBe('invalid_arguments');
    expect(e.message).toContain('Each list item is one plain string');
    expect(e.message).toContain('"stories": [');
  });

  it('remember: a question reworded again and again is refused after two rewordings', async () => {
    const recent: { text: string; createdAt: string }[] = [];
    const s = setup({ recentCuriosities: () => recent });
    const ctx = s.dmCtx(MORGAN);
    const asks = [
      'Has anyone tested a friendly error page against a raw 500 page on user ratings or return visits?',
      'Is there any controlled test comparing raw 500 pages with friendly ones on user return or trust?',
      'Does a friendly 500 page help users who are already stuck, measured with a real test on a webshop?',
      'Do users rate a site higher after a clear error page than after a raw 500 page, in a controlled test?',
    ];
    const results: string[] = [];
    for (const q of asks) {
      const r = await s.call('remember', { kind: 'curiosity', person: 'Morgan', content: q }, ctx);
      results.push(r.ok ? 'ok' : (JSON.parse(r.content) as { error: { code: string } }).error.code);
      recent.push({ text: q, createdAt: new Date(s.clock.nowMs()).toISOString() });
    }
    expect(results).toEqual(['ok', 'ok', 'ok', 'repeated_question']);
    const other = await s.call(
      'remember',
      { kind: 'curiosity', person: 'Morgan', content: 'Why do tide pools stay warm after sunset?' },
      ctx,
    );
    expect(other.ok).toBe(true);
  });
});
