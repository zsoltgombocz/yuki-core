import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createContentRepository,
  createMemoryRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { applyContentAction } from '../src/content.js';

const OWNER = 'discord:1000000000000000001';
const TAYLOR = 'discord:222222222222222222';
const config = {
  output_guard: { ngram: true, window_days: 30, repetition_threshold: 0.8 },
  owner: { person_id: OWNER, display_name: 'Morgan' },
};

describe('yukictl content apply', () => {
  it("approval re-runs the private-text guard: a version repeating someone else's private memory is refused", () => {
    const clock = createFakeClock('2026-12-27T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    unwrap(
      createMemoryRepository(db, { clock, ids }).write(
        {
          kind: 'person_fact',
          content: 'Taylor said the surgery is on Friday at the old clinic downtown',
          personId: TAYLOR,
        },
        createTaint(privateTo(TAYLOR)),
      ),
    );
    const repo = createContentRepository(db, { clock, ids });
    const made = applyContentAction(db, config as never, clock, 'new', {
      kind: 'post',
      platforms: ['x'],
      title: 'Friday',
      pitch: 'A post about Fridays',
    });
    expect(made).toMatchObject({ ok: true, status: 'drafting' });
    const id = made.ok ? made.id : '';
    const v = unwrap(
      repo.addVersion(
        id,
        { posts: [{ text: 'Big day: the surgery is on Friday at the old clinic downtown!' }] },
        PUBLIC,
        createTaint(PUBLIC),
      ),
    ).version;
    unwrap(repo.move(id, 'review', { actor: 'system', reason: 'r' }, PUBLIC, createTaint(PUBLIC)));
    expect(
      applyContentAction(db, config as never, clock, 'approve', {
        id,
        versionId: v.id,
        hash: v.hash,
      }),
    ).toMatchObject({ ok: false, code: 'not_allowed' });
    expect(repo.get(id, PUBLIC)?.status).toBe('review');
    expect(
      applyContentAction(db, config as never, clock, 'decide', { id, decision: 'bogus' }),
    ).toMatchObject({ ok: false, code: 'invalid' });
  });

  it("what only the owner could see (their DM, the item itself) never blocks the owner's approval", () => {
    const clock = createFakeClock('2026-12-27T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    unwrap(
      createMemoryRepository(db, { clock, ids }).write(
        {
          kind: 'note',
          content: 'post one: i have seen your internet and it is cute, i will allow it',
          personId: OWNER,
        },
        createTaint(privateTo(OWNER)),
      ),
    );
    const repo = createContentRepository(db, { clock, ids });
    const id = unwrap(
      repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Teaser one: the observation of the internet',
          pitch: 'First teaser setting the tone of a lazy goddess watching',
          status: 'drafting',
          origin: 'conversation',
          source: { type: 'chat', ref: null },
          from: [],
        },
        createTaint(privateTo(OWNER)),
      ),
    ).id;
    const v = unwrap(
      repo.addVersion(
        id,
        { posts: [{ text: 'i have seen your internet and it is cute, i will allow it.' }] },
        privateTo(OWNER),
        createTaint(privateTo(OWNER)),
      ),
    ).version;
    unwrap(
      repo.move(
        id,
        'review',
        { actor: 'system', reason: 'r' },
        privateTo(OWNER),
        createTaint(privateTo(OWNER)),
      ),
    );
    expect(
      applyContentAction(db, config as never, clock, 'approve', {
        id,
        versionId: v.id,
        hash: v.hash,
      }),
    ).toMatchObject({ ok: true, status: 'approved' });
  });

  it('plans the day of posting and attaches a picture through the same params the web sends', () => {
    const clock = createFakeClock('2026-12-27T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const repo = createContentRepository(db, { clock, ids });
    const made = applyContentAction(db, config as never, clock, 'new', {
      kind: 'post',
      platforms: ['x'],
      title: 'Comets',
      pitch: 'Comets are weird',
    });
    const id = made.ok ? made.id : '';
    // Not planned before review.
    expect(
      applyContentAction(db, config as never, clock, 'plan', { id, day: '2026-12-29' }),
    ).toMatchObject({ ok: false, code: 'not_allowed' });
    unwrap(repo.addVersion(id, { posts: [{ text: 'Comets!' }] }, PUBLIC, createTaint(PUBLIC)));
    unwrap(repo.move(id, 'review', { actor: 'system', reason: 'r' }, PUBLIC, createTaint(PUBLIC)));
    expect(
      applyContentAction(db, config as never, clock, 'plan', { id, day: '2026-12-29' }),
    ).toMatchObject({ ok: true, status: 'review', message: 'planned for 2026-12-29' });
    expect(
      applyContentAction(db, config as never, clock, 'plan', { id, day: '29.12.2026' }),
    ).toMatchObject({ ok: false, code: 'invalid' });
    expect(applyContentAction(db, config as never, clock, 'plan', { id, day: null })).toMatchObject(
      { ok: true, message: 'not planned' },
    );
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64');
    expect(
      applyContentAction(db, config as never, clock, 'image', {
        id,
        image: { mime: 'image/png', data: png },
      }),
    ).toMatchObject({ ok: true, message: 'picture attached (9 bytes)' });
    // The bytes must be the declared type.
    expect(
      applyContentAction(db, config as never, clock, 'image', {
        id,
        image: { mime: 'image/webp', data: png },
      }),
    ).toMatchObject({ ok: false, code: 'invalid' });
    expect(
      applyContentAction(db, config as never, clock, 'image', {
        id,
        image: { mime: 'image/gif', data: png },
      }),
    ).toMatchObject({ ok: false, code: 'invalid' });
    expect(
      applyContentAction(db, config as never, clock, 'image', { id, image: null }),
    ).toMatchObject({ ok: true, message: 'picture removed' });
  });
});
