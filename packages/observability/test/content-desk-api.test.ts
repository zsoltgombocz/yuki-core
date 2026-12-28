import { afterEach, describe, expect, it } from 'vitest';
import { createIdGenerator, unwrap } from '@yuki/kernel';
import { PUBLIC, createContentOwnerDesk, createContentRepository, createTaint } from '@yuki/memory';
import { contentDetailSchema, contentListSchema } from '../src/index.js';
import { startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7]);

describe("the owner's planned day and picture in the content API", () => {
  it('lists the planned day and the picture, serves the bytes, and 404s without one', async () => {
    const s = await startApi();
    running.push(s);
    const ids = createIdGenerator({ clock: s.clock });
    const repo = createContentRepository(s.db, { clock: s.clock, ids });
    const desk = createContentOwnerDesk(s.db, { clock: s.clock, ids });
    const item = unwrap(
      repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Low tide',
          pitch: 'Why low tide is a daily miracle',
          status: 'drafting',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    );
    unwrap(
      repo.addVersion(item.id, { posts: [{ text: 'Low tide!' }] }, PUBLIC, createTaint(PUBLIC)),
    );
    unwrap(
      repo.move(item.id, 'review', { actor: 'system', reason: 'ok' }, PUBLIC, createTaint(PUBLIC)),
    );

    const none = await s.get(`/api/v1/content/${item.id}/image`);
    expect(none.status).toBe(404);
    const bare = contentListSchema.parse(await (await s.get('/api/v1/content')).json());
    expect(bare.items.find((i) => i.id === item.id)).toMatchObject({
      plannedFor: null,
      image: null,
    });

    unwrap(desk.plan(item.id, '2026-12-14'));
    unwrap(desk.attachImage(item.id, { mime: 'image/png', bytes: PNG }));

    const list = contentListSchema.parse(await (await s.get('/api/v1/content')).json());
    const row = list.items.find((i) => i.id === item.id);
    expect(row?.plannedFor).toBe('2026-12-14');
    expect(row?.image).toMatchObject({ mime: 'image/png', size: PNG.byteLength });
    const detail = contentDetailSchema.parse(
      await (await s.get(`/api/v1/content/${item.id}`)).json(),
    );
    expect(detail.allowed).toEqual(expect.arrayContaining(['plan', 'image']));

    const img = await s.get(`/api/v1/content/${item.id}/image`);
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/png');
    expect(img.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await s.get('/api/v1/content/NOPE/image')).status).toBe(404);
  });
});
