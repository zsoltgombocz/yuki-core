import { unwrap } from '@yuki/kernel';
import {
  PUBLIC,
  createContentDeskRecords,
  createMindRepository,
  createTaint,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { BUILTIN_TOOL_NAMES } from '../src/index.js';
import { MORGAN, TAYLOR, setup } from './helpers.js';

const parse = (content: string) => JSON.parse(content) as Record<string, unknown>;

describe('content tools', () => {
  it('no tool can approve, withdraw or publish', () => {
    const s = setup();
    const names = (['chat', 'proactive', 'slow'] as const).flatMap((k) =>
      s.registry.definitions(k).map((d) => ({
        name: d.name,
        params: Object.keys((d.parameters as { properties?: object }).properties ?? {}),
      })),
    );
    for (const n of [...BUILTIN_TOOL_NAMES, ...names.map((x) => x.name)])
      expect(n).not.toMatch(/approv|publish|withdraw|declassif/);
    // The content tools take no approval, hash or publication URL (a list may filter by status).
    for (const d of names.filter((x) => x.name.startsWith('content_')))
      for (const p of d.params) expect(p).not.toMatch(/approv|publish|hash|^url$|version_id/);
    expect(names.map((d) => d.name)).toEqual(
      expect.arrayContaining(['content_list', 'content_propose', 'content_draft']),
    );
  });

  it('in chat they answer only the owner: never someone else, nor a turn without one author', async () => {
    const s = setup();
    const asks = [
      s.dmCtx(TAYLOR),
      // Someone else in a public channel.
      s.ctx(PUBLIC, { turnAuthor: TAYLOR }),
      // A room turn of several people has no author.
      s.ctx(PUBLIC),
      // Someone else's turn in a group DM with the owner.
      s.ctx(privateTo(MORGAN.id, TAYLOR.id), { turnAuthor: TAYLOR }),
    ];
    for (const c of asks) {
      const list = await s.call('content_list', {}, c);
      const propose = await s.call(
        'content_propose',
        { kind: 'post', title: 'Hello X', pitch: 'A first post' },
        c,
      );
      const draft = await s.call('content_draft', { id: 'X', posts: [{ text: 'hi' }] }, c);
      const view = await s.call('content_view', { id: 'X' }, c);
      for (const r of [list, propose, draft, view]) expect(r.code).toBe('not_allowed');
    }
    expect(s.content.list(privateTo(MORGAN.id))).toEqual([]);
  });

  it('an account her X account already follows is not suggested (from the stored following list)', async () => {
    const s = setup({ followed: ['tidewatcher'] });
    const dm = s.dmCtx(MORGAN);
    const r = await s.call(
      'content_propose',
      { kind: 'follow', title: '@TideWatcher', pitch: 'Tides', target_url: '@TideWatcher' },
      dm,
    );
    expect(r.code).toBe('already_following');
    const other = await s.call(
      'content_propose',
      { kind: 'follow', title: '@stormnotes', pitch: 'Storms', target_url: '@stormnotes' },
      dm,
    );
    expect(parse(other.content)).toMatchObject({ ok: true });
  });

  it('an account to follow goes in as a candidate with its profile link, once; it is never drafted', async () => {
    const s = setup();
    const dm = s.dmCtx(MORGAN);
    const p = await s.call(
      'content_propose',
      {
        kind: 'follow',
        title: '@tidewatcher',
        pitch: 'Tide charts with jokes, close to what the owner likes',
        target_url: 'https://twitter.com/tidewatcher/status/42',
      },
      dm,
    );
    expect(parse(p.content)).toMatchObject({ ok: true, status: 'idea' });
    const id = String(parse(p.content).id);
    expect(s.content.get(id, privateTo(MORGAN.id))).toMatchObject({
      kind: 'follow',
      targetUrl: 'https://x.com/tidewatcher',
    });
    const list = JSON.parse((await s.call('content_list', {}, dm)).content) as unknown[];
    expect(list).toEqual([
      expect.objectContaining({ id, kind: 'follow', url: 'https://x.com/tidewatcher' }),
    ]);
    const again = await s.call(
      'content_propose',
      { kind: 'follow', title: 'Tide', pitch: 'Again', target_url: '@TideWatcher' },
      dm,
    );
    expect(again.code).toBe('already_in_hub');
    const noLink = await s.call(
      'content_propose',
      { kind: 'follow', title: 'Someone', pitch: 'No link', target_url: 'https://example.com/a' },
      dm,
    );
    expect(noLink.code).toBe('invalid_url');
    const draft = await s.call('content_draft', { id, posts: [{ text: 'hi' }] }, dm);
    expect(draft.code).toBe('not_allowed');
  });

  it('asks before a post on a topic already in the hub, and lets a different one through on request', async () => {
    const s = setup();
    const dm = s.dmCtx(MORGAN);
    const first = await s.call(
      'content_propose',
      { kind: 'post', title: 'Pineapple pizza ruling', pitch: 'My verdict on pineapple pizza' },
      dm,
    );
    expect(parse(first.content)).toMatchObject({ ok: true });
    const again = await s.call(
      'content_propose',
      {
        kind: 'post',
        title: 'Pineapple pizza: a verdict',
        pitch: 'The final word on pineapple pizza',
      },
      dm,
    );
    expect(again.code).toBe('maybe_repeat');
    expect(again.content).toContain('Pineapple pizza ruling');
    const different = await s.call(
      'content_propose',
      {
        kind: 'post',
        title: 'Pineapple pizza ruling, part two',
        pitch: 'The appeal of my pineapple pizza verdict',
        not_a_repeat: true,
      },
      dm,
    );
    expect(parse(different.content)).toMatchObject({ ok: true });
    // A second reply to the same post on X is refused.
    const reply = { kind: 'reply', title: 'Reply to Taylor', pitch: 'Say hi back' } as const;
    const r1 = await s.call(
      'content_propose',
      { ...reply, target_url: 'https://x.com/taylor/status/1?s=20' },
      dm,
    );
    expect(parse(r1.content)).toMatchObject({ ok: true });
    const r2 = await s.call(
      'content_propose',
      { ...reply, target_url: 'https://x.com/taylor/status/1' },
      dm,
    );
    expect(r2.code).toBe('already_in_hub');
  });

  it("the owner's request in a public channel goes straight to drafting, public from the start", async () => {
    const s = setup();
    const channel = s.ctx(PUBLIC, { turnAuthor: MORGAN });
    const p = await s.call(
      'content_propose',
      { kind: 'post', title: 'Hello channel', pitch: 'A post the owner asked for in public' },
      channel,
    );
    expect(p.ok).toBe(true);
    const id = String(parse(p.content).id);
    expect(parse(p.content).status).toBe('drafting');
    expect(s.content.get(id, PUBLIC)).toMatchObject({ visibility: PUBLIC });
    const d = await s.call('content_draft', { id, posts: [{ text: 'Hello, channel!' }] }, channel);
    expect(parse(d.content)).toMatchObject({ ok: true, version: 1 });
    expect(s.content.currentVersion(id, PUBLIC)?.visibility).toEqual(PUBLIC);
  });

  it("the owner's request in the DM goes straight to drafting, private to the owner, and her draft too", async () => {
    const s = setup();
    const dm = s.dmCtx(MORGAN);
    const p = await s.call(
      'content_propose',
      { kind: 'post', title: 'Hello X', pitch: 'A first post for X' },
      dm,
    );
    expect(p.ok).toBe(true);
    const id = String(parse(p.content).id);
    expect(parse(p.content).status).toBe('drafting');
    const item = s.content.get(id, privateTo(MORGAN.id));
    expect(item).toMatchObject({ visibility: privateTo(MORGAN.id), source: { type: 'chat' } });
    const d = await s.call('content_draft', { id, posts: [{ text: 'Hi, I am new here.' }] }, dm);
    expect(parse(d.content)).toMatchObject({ ok: true, version: 1, status: 'checking' });
    const list = await s.call('content_list', {}, s.dmCtx(MORGAN));
    expect(JSON.parse(list.content)).toEqual([
      { id, kind: 'post', status: 'checking', title: 'Hello X', new: false },
    ]);
    const view = await s.call('content_view', { id }, s.dmCtx(MORGAN));
    expect(parse(view.content)).toMatchObject({
      id,
      status: 'checking',
      pitch: 'A first post for X',
      version: { n: 1, author: 'yuki', posts: ['Hi, I am new here.'], checks: null },
    });
    // The owner's picture shows only as a fact.
    expect(parse(view.content)).not.toHaveProperty('imageAttached');
    createContentDeskRecords(s.db, { clock: s.clock }).setImage(id, {
      mime: 'image/png',
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    const withImage = parse((await s.call('content_view', { id }, s.dmCtx(MORGAN))).content);
    expect(withImage.imageAttached).toBe(true);
    expect(JSON.stringify(withImage)).not.toMatch(/iVBOR|image\/png/);
    expect((await s.call('content_view', { id: 'nope' }, s.dmCtx(MORGAN))).code).toBe('not_found');
    // Public moments never see it.
    expect(s.content.get(id, PUBLIC)).toBeUndefined();
  });

  it('a background run working for the owner alone proposes like the owner asked: drafting, private to the owner', async () => {
    const s = setup();
    const forOwner = s.ctx(privateTo(MORGAN.id), { runKind: 'slow', subject: MORGAN });
    const p = await s.call(
      'content_propose',
      { kind: 'post', title: 'Teaser one', pitch: 'A silhouette teaser' },
      forOwner,
    );
    expect(parse(p.content)).toMatchObject({ ok: true, status: 'drafting' });
    const item = s.content.get(String(parse(p.content).id), privateTo(MORGAN.id));
    expect(item).toMatchObject({ origin: 'conversation', visibility: privateTo(MORGAN.id) });
    // Working for someone else, or for the owner with someone else in the room, is not asked.
    const other = await s.call(
      'content_propose',
      { kind: 'post', title: 'Teaser two', pitch: 'Another teaser' },
      s.ctx(privateTo(TAYLOR.id), { runKind: 'slow', subject: TAYLOR }),
    );
    expect(other.code).toBe('private_run');
    const shared = await s.call(
      'content_propose',
      { kind: 'post', title: 'Teaser three', pitch: 'Another teaser' },
      s.ctx(privateTo(MORGAN.id, TAYLOR.id), { runKind: 'slow', subject: MORGAN }),
    );
    expect(shared.code).toBe('private_run');
  });

  it('her own ideas need a public moment and a project or curiosity, under the daily cap; drafts never touch an approved item', async () => {
    const s = setup();
    const mind = createMindRepository(s.db, { clock: s.clock, ids: s.ids });
    const q = unwrap(
      mind.createNode(
        { type: 'curiosity', title: 'Tides', status: 'open', origin: 'own_thought' },
        createTaint(PUBLIC),
      ),
    ).id;
    const slow = s.ctx(PUBLIC, { runKind: 'slow' });
    const none = await s.call(
      'content_propose',
      { kind: 'post', title: 'Tides', pitch: 'Why tides' },
      slow,
    );
    expect(none.code).toBe('from_required');
    const priv = await s.call(
      'content_propose',
      { kind: 'post', title: 'Tides', pitch: 'Why tides', from: [q] },
      s.ctx(privateTo(TAYLOR.id), { runKind: 'slow' }),
    );
    expect(priv.code).toBe('private_run');
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await s.call(
        'content_propose',
        { kind: 'thread', title: `Tides ${String(i)}`, pitch: 'Why tides', from: [q] },
        slow,
      );
      expect(parse(r.content)).toMatchObject({ ok: true, status: 'idea' });
      ids.push(String(parse(r.content).id));
    }
    const fourth = await s.call(
      'content_propose',
      { kind: 'post', title: 'Tides 4', pitch: 'Why tides', from: [q] },
      slow,
    );
    expect(fourth.code).toBe('too_many');
    // An idea waits for the owner: she cannot draft it before it is accepted.
    const early = await s.call('content_draft', { id: ids[0], posts: [{ text: 'x' }] }, slow);
    expect(early.code).toBe('not_allowed');
    s.db.prepare("UPDATE mind_nodes SET status = 'approved' WHERE id = ?").run(ids[1]);
    const approved = await s.call('content_draft', { id: ids[1], posts: [{ text: 'x' }] }, slow);
    expect(approved.code).toBe('not_allowed');
  });
});
