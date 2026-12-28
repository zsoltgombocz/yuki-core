import { describe, expect, it } from 'vitest';
import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createContentOwnerDesk,
  createContentRepository,
  createTaint,
  createXStore,
  migrate,
  openDatabase,
} from '@yuki/memory';
import { contentDetail, contentListSchema, listContent } from '../src/index.js';

describe('content metrics in the content API', () => {
  it('a published item carries the public numbers of its post (audience data), validated by the contract', () => {
    const clock = createFakeClock('2026-12-27T10:00:00.000Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const repo = createContentRepository(db, { clock, ids });
    const desk = createContentOwnerDesk(db, { clock, ids });
    const item = unwrap(
      repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Tide pools',
          pitch: 'Why tide pools are tiny oceans',
          status: 'drafting',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    );
    const { version } = unwrap(
      repo.addVersion(item.id, { posts: [{ text: 'Tiny oceans.' }] }, PUBLIC, createTaint(PUBLIC)),
    );
    unwrap(
      repo.move(item.id, 'review', { actor: 'system', reason: 'ok' }, PUBLIC, createTaint(PUBLIC)),
    );
    const a = unwrap(desk.approve(item.id, version.id, version.hash, () => false));
    unwrap(desk.publish(item.id, a.approval.id, 'x', 'https://x.com/yuki_ai/status/800'));
    const before = listContent(db, clock, {});
    expect(before.items[0]?.publications[0]?.metrics).toBeNull();
    createXStore(db, { clock }).putMetrics({
      nodeId: item.id,
      platform: 'x',
      postId: '800',
      status: 'ok',
      metrics: { impressions: 1200, likes: 40, reposts: 5, replies: 3, quotes: 1, bookmarks: null },
    });
    const list = listContent(db, clock, {});
    expect(contentListSchema.safeParse(list).success).toBe(true);
    expect(list.items[0]?.publications[0]?.metrics).toMatchObject({
      status: 'ok',
      likes: 40,
      impressions: 1200,
      bookmarks: null,
    });
    expect(contentDetail(db, clock, item.id)?.item.publications[0]?.metrics?.likes).toBe(40);
  });
});
