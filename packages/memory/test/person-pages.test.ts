import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC,
  activityEnd,
  activityUntil,
  checkPageUpdate,
  createMemoryRepository,
  createTaint,
  migrate,
  openDatabase,
  pageFor,
  pageIn,
  parsePage,
  privateTo,
  renderPage,
  sameItem,
  type PersonPage,
} from '../src/index.js';

const MORGAN = 'discord:1';
const page: PersonPage = {
  who: 'My friend who builds synths at night.',
  topics: ['modular synths', 'night trains'],
  jokes: ['the cursed patch cable'],
  stories: ['Morgan is moving to a new flat in January'],
  curious: ['whether the oscillator kit worked'],
  style: 'short messages, lots of teasing',
};

function setup() {
  const clock = createFakeClock('2026-12-21T18:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
  return { clock, memories };
}

describe('person pages', () => {
  it('render and read back the same page', () => {
    expect(parsePage(renderPage(page))).toEqual(page);
  });

  it('never lose a running joke, story or question by a rewrite: only as resolved or faded', () => {
    const rewritten: PersonPage = {
      ...page,
      who: 'A night-owl friend; we talk synths.',
      // Rephrased, still the same item.
      jokes: ['the cursed patch cable joke'],
      stories: [],
      curious: ['whether the oscillator kit worked', 'how the new flat feels'],
    };
    expect(checkPageUpdate(parsePage(renderPage(page)), rewritten, []).missing).toEqual([
      { list: 'stories', item: 'Morgan is moving to a new flat in January' },
    ]);
    expect(
      checkPageUpdate(parsePage(renderPage(page)), rewritten, [
        { item: 'Morgan is moving to a new flat in January', reason: 'resolved', note: 'moved' },
      ]).missing,
    ).toEqual([]);
    expect(checkPageUpdate(undefined, rewritten, []).missing).toEqual([]);
    expect(sameItem('the cursed patch cable', 'that cursed patch cable story')).toBe(true);
    expect(sameItem('the cursed patch cable', 'night trains')).toBe(false);
  });

  it('a public turn sees only the public page; a private one prefers the private page', () => {
    const s = setup();
    unwrap(
      s.memories.write(
        { kind: 'person_page', personId: MORGAN, content: 'public page' },
        createTaint(PUBLIC),
      ),
    );
    unwrap(
      s.memories.write(
        { kind: 'person_page', personId: MORGAN, content: 'private page: told me about the job' },
        createTaint(privateTo(MORGAN)),
      ),
    );
    expect(pageFor(s.memories, MORGAN, PUBLIC)?.content).toBe('public page');
    expect(pageFor(s.memories, MORGAN, privateTo(MORGAN))?.content).toContain('private page');
    expect(pageIn(s.memories, MORGAN, PUBLIC)?.content).toBe('public page');
    expect(pageIn(s.memories, MORGAN, privateTo(MORGAN))?.content).toContain('private page');
  });

  it('activity ends: local time in the zone, and what is still running', () => {
    expect(activityEnd('2026-12-21 22:30', 'Europe/Budapest')).toBe('2026-12-21T21:30:00.000Z');
    expect(activityEnd('2026-12-21T21:30:00Z', 'Europe/Budapest')).toBe('2026-12-21T21:30:00.000Z');
    expect(activityEnd('tonight', 'Europe/Budapest')).toBeUndefined();
    const s = setup();
    const t = createTaint(privateTo(MORGAN));
    unwrap(
      s.memories.write(
        {
          kind: 'thread',
          personId: MORGAN,
          content: 'Morgan is watching a movie',
          endsAt: '2026-12-21T20:30:00.000Z',
        },
        t,
      ),
    );
    unwrap(
      s.memories.write(
        {
          kind: 'thread',
          personId: MORGAN,
          content: 'Morgan had an exam',
          endsAt: '2026-12-21T10:00:00.000Z',
        },
        t,
      ),
    );
    const now = s.clock.nowMs();
    expect(activityUntil(s.memories, MORGAN, privateTo(MORGAN), now)).toBe(
      Date.parse('2026-12-21T20:30:00.000Z'),
    );
    s.clock.advance(3 * 3_600_000);
    expect(activityUntil(s.memories, MORGAN, privateTo(MORGAN), s.clock.nowMs())).toBeUndefined();
  });
});
