import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  CONTENT_MOVES,
  CONTENT_STATUSES,
  PUBLIC,
  YUKI_CONTENT_MOVES,
  contentHash,
  contentMoveAllowed,
  createContentOwnerDesk,
  createContentRepository,
  createMindExposureStore,
  createMindRepository,
  createProductionRepository,
  createTaint,
  CONTENT_IMAGE_MAX_BYTES,
  createContentDeskRecords,
  isXUrl,
  xProfileUrl,
  contentOverlap,
  repeatedContent,
  lengthCheck,
  migrate,
  openDatabase,
  privateTo,
  type ContentStatus,
} from '../src/index.js';

const OWNER = 'discord:1000000000000000001';
const OTHER = 'discord:222222222222222222';
const never = (): boolean => false;

function setup() {
  const clock = createFakeClock('2026-12-27T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  return {
    clock,
    db,
    ids,
    repo: createContentRepository(db, { clock, ids }),
    desk: createContentOwnerDesk(db, { clock, ids }),
    mind: createMindRepository(db, { clock, ids }),
  };
}

type S = ReturnType<typeof setup>;

/** A public post of hers in review, with one version. */
function inReview(s: S, text = 'Tide pools are tiny oceans.') {
  const item = unwrap(
    s.repo.create(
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
    s.repo.addVersion(item.id, { posts: [{ text }] }, PUBLIC, createTaint(PUBLIC)),
  );
  unwrap(
    s.repo.move(
      item.id,
      'review',
      { actor: 'system', reason: 'checked' },
      PUBLIC,
      createTaint(PUBLIC),
    ),
  );
  return { id: item.id, version };
}

describe('content move table', () => {
  // The move table of the spec, written out once more: anything not listed is refused.
  const SPEC: Record<ContentStatus, ContentStatus[]> = {
    idea: ['drafting', 'deferred', 'rejected'],
    deferred: ['drafting', 'rejected'],
    drafting: ['checking', 'failed', 'rejected'],
    checking: ['review', 'revising', 'failed'],
    revising: ['checking', 'failed', 'rejected'],
    review: ['approved', 'revising', 'rejected', 'checking'],
    approved: ['published', 'review'],
    failed: ['revising', 'rejected'],
    published: [],
    rejected: [],
  };

  it('allows exactly the listed moves and refuses every other one', () => {
    for (const from of CONTENT_STATUSES)
      for (const to of CONTENT_STATUSES) {
        if (from === to) continue;
        expect(contentMoveAllowed(from, to), `${from} → ${to}`).toBe(SPEC[from].includes(to));
      }
    expect(CONTENT_MOVES).toEqual(SPEC);
  });

  it('her own moves are a subset and refuse everything else (no accept, approve, publish or reject)', () => {
    const s = setup();
    for (const from of CONTENT_STATUSES) {
      for (const [to, allowed] of CONTENT_STATUSES.map(
        (t) => [t, (YUKI_CONTENT_MOVES[from] ?? []).includes(t)] as const,
      )) {
        if (from === to) continue;
        if (allowed) expect(contentMoveAllowed(from, to), `${from} → ${to}`).toBe(true);
        const item = unwrap(
          s.repo.create(
            {
              kind: 'post',
              platforms: ['x'],
              title: 't',
              pitch: 'p',
              status: 'idea',
              origin: 'own_thought',
              source: { type: 'mind_curiosity', ref: null },
            },
            createTaint(PUBLIC),
          ),
        );
        s.db.prepare('UPDATE mind_nodes SET status = ? WHERE id = ?').run(from, item.id);
        const r = s.repo.move(
          item.id,
          to,
          { actor: 'yuki', reason: 'r' },
          PUBLIC,
          createTaint(PUBLIC),
        );
        expect(r.ok, `${from} → ${to}`).toBe(allowed);
      }
    }
    for (const owner of ['approved', 'published', 'rejected', 'deferred'] as const)
      expect(Object.values(YUKI_CONTENT_MOVES).flat()).not.toContain(owner);
  });
});

describe('content repository', () => {
  it('a draft written in the owner DM is private to the owner and cannot be published before approval', () => {
    const s = setup();
    const dm = privateTo(OWNER);
    const item = unwrap(
      s.repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Debut post',
          pitch: 'Say hello to X',
          status: 'drafting',
          origin: 'conversation',
          source: { type: 'chat', ref: null },
        },
        createTaint(dm),
      ),
    );
    const { version } = unwrap(
      s.repo.addVersion(item.id, { posts: [{ text: 'Hello, X!' }] }, dm, createTaint(dm)),
    );
    expect(version.visibility).toEqual(dm);
    expect(s.repo.get(item.id, PUBLIC)).toBeUndefined();
    expect(s.repo.get(item.id, privateTo(OTHER))).toBeUndefined();
    expect(s.repo.list(PUBLIC)).toEqual([]);
    // Not approved: no approval to publish with, and the status does not allow it.
    const pub = s.desk.publish(item.id, 'A1', 'x', 'https://x.com/yuki/status/1');
    expect(pub.ok ? 'ok' : pub.error.code).toBe('not_allowed');
    unwrap(
      s.repo.move(item.id, 'review', { actor: 'system', reason: 'checked' }, dm, createTaint(dm)),
    );
    // The owner's approval is the only thing that declassifies.
    const a = unwrap(s.desk.approve(item.id, version.id, version.hash, never));
    expect(a.item.visibility).toEqual(PUBLIC);
    const v = s.repo.currentVersion(item.id, PUBLIC);
    expect(v).toMatchObject({ visibility: PUBLIC, declassifiedBy: 'owner' });
    unwrap(s.desk.publish(item.id, a.approval.id, 'x', 'https://x.com/yuki/status/1'));
    expect(s.repo.get(item.id, PUBLIC)?.status).toBe('published');
  });

  it('approving a private item guards its title and pitch too: a hit is refused and nothing goes public', () => {
    const s = setup();
    const dm = privateTo(OWNER);
    const item = unwrap(
      s.repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'About PRIVATE-CANARY-TITLE',
          pitch: 'Say hello, mention PRIVATE-CANARY-PITCH',
          status: 'drafting',
          origin: 'conversation',
          source: { type: 'chat', ref: null },
        },
        createTaint(dm),
      ),
    );
    const { version } = unwrap(
      s.repo.addVersion(item.id, { posts: [{ text: 'Hello, X!' }] }, dm, createTaint(dm)),
    );
    unwrap(
      s.repo.move(item.id, 'review', { actor: 'system', reason: 'checked' }, dm, createTaint(dm)),
    );
    for (const canary of ['PRIVATE-CANARY-TITLE', 'PRIVATE-CANARY-PITCH']) {
      const r = s.desk.approve(item.id, version.id, version.hash, (t) => t.includes(canary));
      expect(r.ok ? 'ok' : r.error.code, canary).toBe('not_allowed');
    }
    expect(s.repo.get(item.id, PUBLIC)).toBeUndefined();
    expect(s.repo.currentVersion(item.id, dm)?.visibility).toEqual(dm);
    // Without a hit it is approved and goes public.
    expect(
      unwrap(s.desk.approve(item.id, version.id, version.hash, never)).item.visibility,
    ).toEqual(PUBLIC);
  });

  it('a wrong hash or an older version is stale; a guard hit or a too long post is refused', () => {
    const s = setup();
    const { id, version } = inReview(s);
    const wrong = s.desk.approve(id, version.id, '0'.repeat(64), never);
    expect(wrong.ok ? 'ok' : wrong.error.code).toBe('stale');
    const guarded = s.desk.approve(id, version.id, version.hash, (t) => t.includes('tiny'));
    expect(guarded.ok ? 'ok' : guarded.error.code).toBe('not_allowed');
    expect(s.repo.get(id, PUBLIC)?.status).toBe('review');
    // A newer version makes the shown one stale.
    const next = unwrap(
      s.repo.addVersion(id, { posts: [{ text: 'x'.repeat(281) }] }, PUBLIC, createTaint(PUBLIC)),
    );
    unwrap(
      s.repo.move(id, 'review', { actor: 'system', reason: 'r' }, PUBLIC, createTaint(PUBLIC)),
    );
    const old = s.desk.approve(id, version.id, version.hash, never);
    expect(old.ok ? 'ok' : old.error.code).toBe('stale');
    const long = s.desk.approve(id, next.version.id, next.version.hash, never);
    expect(long.ok ? 'ok' : long.error.code).toBe('not_allowed');
    expect(s.desk.allowed(id)).not.toContain('approve');
    // A tampered stored body no longer matches its hash.
    s.db
      .prepare('UPDATE content_versions SET body_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...next.version.body, posts: [{ text: 'changed' }] }), next.version.id);
    const tampered = s.desk.approve(id, next.version.id, next.version.hash, never);
    expect(tampered.ok ? 'ok' : tampered.error.code).toBe('stale');
  });

  it('an edit after approval revokes it and the item is checked again', () => {
    const s = setup();
    const { id, version } = inReview(s);
    const a = unwrap(s.desk.approve(id, version.id, version.hash, never));
    expect(s.desk.allowed(id)).toEqual(['publish', 'withdraw', 'edit', 'plan', 'image']);
    const stale = s.desk.edit(id, 'OLD', { posts: [{ text: 'mine' }] });
    expect(stale.ok ? 'ok' : stale.error.code).toBe('stale');
    const e = unwrap(
      s.desk.edit(id, version.id, { posts: [{ text: 'Tide pools: tiny oceans.' }] }),
    );
    expect(e.item.status).toBe('checking');
    expect(e.version).toMatchObject({ n: 2, author: 'owner' });
    expect(s.repo.approvals(id, PUBLIC)[0]).toMatchObject({ id: a.approval.id });
    expect(s.repo.approvals(id, PUBLIC)[0]?.revokedAt).not.toBeNull();
    // The revoked approval cannot be published with.
    s.db.prepare("UPDATE mind_nodes SET status = 'approved' WHERE id = ?").run(id);
    const r = s.desk.publish(id, a.approval.id, 'x', 'https://x.com/yuki/status/2');
    expect(r.ok ? 'ok' : r.error.code).toBe('stale');
    const events = s.repo.events(id, PUBLIC).map((x) => [x.type, x.from, x.to, x.actor]);
    expect(events).toContainEqual(['status', 'review', 'approved', 'owner']);
    expect(events).toContainEqual(['status', 'approved', 'review', 'owner']);
    expect(events).toContainEqual(['status', 'review', 'checking', 'owner']);
    expect(events).toContainEqual(['created', null, null, 'yuki']);
  });

  it('withdrawing returns an approved item to review', () => {
    const s = setup();
    const { id, version } = inReview(s);
    unwrap(s.desk.approve(id, version.id, version.hash, never));
    expect(unwrap(s.desk.decide(id, 'withdraw')).status).toBe('review');
    expect(s.repo.approvals(id, PUBLIC).every((x) => x.revokedAt !== null)).toBe(true);
  });

  it('recording the same publication twice returns the first; a non-X host is refused', () => {
    const s = setup();
    const { id, version } = inReview(s);
    const a = unwrap(s.desk.approve(id, version.id, version.hash, never));
    for (const bad of [
      'https://evil.example/x.com/status/1',
      'http://x.com/yuki/status/1',
      'https://x.com.evil.example/1',
      'https://user:pw@x.com/1',
      'not a url',
    ]) {
      const r = s.desk.publish(id, a.approval.id, 'x', bad);
      expect(r.ok ? 'ok' : r.error.code, bad).toBe('invalid');
    }
    const first = unwrap(
      s.desk.publish(id, a.approval.id, 'x', 'https://twitter.com/yuki/status/9'),
    );
    const again = unwrap(s.desk.publish(id, a.approval.id, 'x', 'https://x.com/yuki/status/10'));
    expect(again.existing).toBe(true);
    expect(again.publication).toEqual(first.publication);
    expect(s.repo.publications(id, PUBLIC)).toHaveLength(1);
    expect(s.repo.get(id, PUBLIC)?.status).toBe('published');
  });

  it('the owner decides ideas; changes need a note', () => {
    const s = setup();
    const idea = unwrap(
      s.repo.create(
        {
          kind: 'thread',
          platforms: ['x'],
          title: 'Moon',
          pitch: 'A thread on the moon',
          status: 'idea',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    );
    expect(s.desk.allowed(idea.id)).toEqual(['accept', 'defer', 'reject', 'image']);
    expect(unwrap(s.desk.decide(idea.id, 'defer')).status).toBe('deferred');
    expect(unwrap(s.desk.decide(idea.id, 'accept')).status).toBe('drafting');
    const { id } = inReview(s);
    const noNote = s.desk.decide(id, 'changes');
    expect(noNote.ok ? 'ok' : noNote.error.code).toBe('invalid');
    const c = unwrap(s.desk.decide(id, 'changes', 'shorter please'));
    expect(c).toMatchObject({ status: 'revising', note: 'shorter please' });
  });

  it('an item is new until a delivered reply to the owner alone carried it; outreach marks it', () => {
    const s = setup();
    const exposure = createMindExposureStore(s.db, { clock: s.clock });
    const idea = unwrap(
      s.repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Rain',
          pitch: 'Rain sounds',
          status: 'idea',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    );
    expect(s.repo.isNew(idea, OWNER)).toBe(true);
    s.clock.advance(60_000);
    // A public reply carrying it does not count; one to the owner alone does.
    exposure.record({
      runId: 'R1',
      lane: 'discord:ch:1',
      visibility: PUBLIC,
      thoughtId: null,
      thoughtSimilarity: null,
      findingId: null,
      findingSimilarity: null,
      nodeIds: [idea.id],
    });
    expect(s.repo.isNew(idea, OWNER)).toBe(true);
    exposure.record({
      runId: 'R2',
      lane: 'discord:dm:1',
      visibility: privateTo(OWNER),
      thoughtId: null,
      thoughtSimilarity: null,
      findingId: null,
      findingSimilarity: null,
      nodeIds: [idea.id],
    });
    expect(s.repo.isNew(idea, OWNER)).toBe(false);
    s.repo.markNotified(idea.id);
    expect(s.repo.get(idea.id, PUBLIC)?.notifiedAt).toBe(s.clock.now().toISOString());
  });

  it('every production has a video item that follows it; accepting a video idea starts its production', () => {
    const s = setup();
    const project = unwrap(
      s.mind.createNode(
        { type: 'project', title: 'Tides', status: 'active', origin: 'own_thought' },
        createTaint(PUBLIC),
      ),
    ).id;
    const productions = createProductionRepository(s.db, { clock: s.clock, ids: s.ids });
    const p = unwrap(
      productions.create({
        projectId: project,
        title: 'Tides',
        pitch: 'p',
        origin: { owner: true },
      }),
    );
    const item = s.repo.list(PUBLIC).find((x) => x.productionId === p.id);
    expect(item).toMatchObject({ kind: 'short_video', status: 'drafting', origin: 'owner' });
    unwrap(productions.move(p.id, 'researching', { actor: 'owner' }));
    unwrap(productions.move(p.id, 'scripting', { actor: 'yuki' }));
    unwrap(productions.move(p.id, 'fact_check', { actor: 'yuki' }));
    expect(s.repo.get(item?.id ?? '', PUBLIC)?.status).toBe('checking');
    expect(s.desk.allowed(item?.id ?? '')).toEqual([]);
    unwrap(productions.move(p.id, 'rejected', { actor: 'owner' }));
    // A video idea of the hub (as migrated) becomes a production when the owner accepts it.
    const idea = unwrap(
      s.repo.create(
        {
          kind: 'short_video',
          platforms: [],
          title: 'Tides again',
          pitch: 'Why tides',
          status: 'idea',
          origin: 'own_thought',
          source: { type: 'mind_project', ref: project },
        },
        createTaint(PUBLIC),
      ),
    );
    const accepted = unwrap(s.desk.decide(idea.id, 'accept'));
    expect(accepted.productionId).not.toBeNull();
    expect(accepted.status).toBe('drafting');
    expect(s.repo.list(PUBLIC, { kinds: ['short_video'] })).toHaveLength(2);
  });

  it('a follow candidate is a profile link the owner decides on: followed, later or not; never written', () => {
    const s = setup();
    const make = (targetUrl: string | undefined, status: 'idea' | 'drafting' = 'idea') =>
      s.repo.create(
        {
          kind: 'follow',
          platforms: ['x'],
          title: '@tidewatcher',
          pitch: 'Posts tide charts with jokes; fits what I read about',
          status,
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
          ...(targetUrl !== undefined ? { targetUrl } : {}),
        },
        createTaint(PUBLIC),
      );
    const code = (r: ReturnType<typeof make>) => (r.ok ? 'ok' : r.error.code);
    expect(code(make(undefined))).toBe('invalid');
    expect(code(make('https://x.com/tidewatcher/status/1'))).toBe('invalid');
    expect(code(make('https://x.com/tidewatcher', 'drafting'))).toBe('invalid');
    const item = unwrap(make('https://x.com/tidewatcher'));
    expect(item).toMatchObject({
      kind: 'follow',
      status: 'idea',
      targetUrl: 'https://x.com/tidewatcher',
    });
    expect(s.desk.allowed(item.id)).toEqual(['accept', 'defer', 'reject']);
    // She cannot write it or move it.
    const v = s.repo.addVersion(item.id, { posts: [{ text: 'hi' }] }, PUBLIC, createTaint(PUBLIC));
    expect(v.ok ? 'ok' : v.error.code).toBe('not_allowed');
    const m = s.repo.move(
      item.id,
      'drafting',
      { actor: 'yuki', reason: 'x' },
      PUBLIC,
      createTaint(PUBLIC),
    );
    expect(m.ok ? 'ok' : m.error.code).toBe('not_allowed');
    const changes = s.desk.decide(item.id, 'changes', 'more');
    expect(changes.ok ? 'ok' : changes.error.code).toBe('not_allowed');
    expect(unwrap(s.desk.decide(item.id, 'defer')).status).toBe('deferred');
    expect(s.desk.allowed(item.id)).toEqual(['accept', 'reject']);
    expect(unwrap(s.desk.decide(item.id, 'accept'))).toMatchObject({
      status: 'published',
      attentionAt: null,
    });
    expect(s.desk.allowed(item.id)).toEqual([]);
    expect(s.repo.events(item.id, PUBLIC).at(-1)).toMatchObject({
      actor: 'owner',
      to: 'published',
      reason: 'the owner followed the account',
    });
    const other = unwrap(make('https://x.com/saltmarsh'));
    expect(unwrap(s.desk.decide(other.id, 'reject', 'not my taste')).status).toBe('rejected');
  });

  it('notices an idea that repeats a topic already posted or in the hub, never a rejected one', () => {
    const s = setup();
    const make = (title: string, pitch: string, status: 'idea' | 'drafting') =>
      unwrap(
        s.repo.create(
          {
            kind: 'post',
            platforms: ['x'],
            title,
            pitch,
            status,
            origin: 'own_thought',
            source: { type: 'mind_curiosity', ref: null },
          },
          createTaint(PUBLIC),
        ),
      );
    const tides = make('Low tide ruling', 'Why low tide is the best tide', 'idea');
    const moon = make('Moon facts', 'Three odd things about the moon', 'idea');
    unwrap(s.desk.decide(moon.id, 'reject'));
    const items = s.repo.list(PUBLIC);
    expect(
      repeatedContent(items, { title: 'Low tide: a verdict', pitch: 'My final word on low tide' })
        ?.id,
    ).toBe(tides.id);
    // A rejected item does not block its topic; an unrelated idea passes.
    expect(
      repeatedContent(items, { title: 'Moon facts again', pitch: 'The moon' }),
    ).toBeUndefined();
    expect(
      repeatedContent(items, { title: 'Salt marsh birds', pitch: 'Who lives in a salt marsh' }),
    ).toBeUndefined();
    expect(contentOverlap('a b', 'c d')).toBe(0);
  });

  it('reads an X profile link from a profile, a post or a handle', () => {
    expect(xProfileUrl('https://x.com/Tide_Watcher')).toBe('https://x.com/Tide_Watcher');
    expect(xProfileUrl('https://twitter.com/tide/status/123?s=20')).toBe('https://x.com/tide');
    expect(xProfileUrl('https://mobile.twitter.com/tide')).toBe('https://x.com/tide');
    expect(xProfileUrl('@tide')).toBe('https://x.com/tide');
    for (const bad of [
      'https://x.com/',
      'https://x.com/home',
      'https://x.com/i/lists/1',
      'https://x.com/search?q=tide',
      'https://x.co/tide',
      'https://evil.com/x.com/tide',
      'ftp://x.com/tide',
      'tide',
      'https://x.com/this_handle_is_too_long',
    ])
      expect(xProfileUrl(bad)).toBeUndefined();
  });

  it('hashes canonical JSON; length and URL rules', () => {
    const body = {
      kind: 'post' as const,
      platforms: ['x' as const],
      posts: [{ text: 'a' }],
      targetUrl: null,
      imageBrief: null,
    };
    const reordered = JSON.parse(
      '{"imageBrief":null,"targetUrl":null,"posts":[{"text":"a"}],"platforms":["x"],"kind":"post"}',
    ) as typeof body;
    expect(contentHash(reordered)).toBe(contentHash(body));
    expect(contentHash({ ...body, posts: [{ text: 'b' }] })).not.toBe(contentHash(body));
    expect(lengthCheck({ kind: 'post', posts: [{ text: '😀'.repeat(280) }] }).ok).toBe(true);
    expect(lengthCheck({ kind: 'post', posts: [{ text: 'a' }, { text: 'b' }] }).ok).toBe(false);
    expect(lengthCheck({ kind: 'thread', posts: [{ text: 'a' }, { text: 'b' }] }).ok).toBe(true);
    expect(isXUrl('https://twitter.com/a/status/1')).toBe(true);
    expect(isXUrl('https://mobile.twitter.com/a/status/1')).toBe(false);
    expect(isXUrl('https://www.x.com/a/status/1')).toBe(false);
    expect(isXUrl('https://x.com:8443/a/status/1')).toBe(false);
    expect(isXUrl('https://x.com/')).toBe(false);
    expect(isXUrl('https://x.co/a')).toBe(false);
  });
});

describe("the owner's desk notes: planned day and picture", () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2]);
  const WEBP = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0, 0, 0, 0]),
    Buffer.from('WEBPVP8 '),
  ]);
  const GIF = Buffer.from('GIF89a........');

  it('plans a day in review or approved, clears it any time, and leaves her mind untouched', () => {
    const s = setup();
    const { id, version } = inReview(s);
    const eventsBefore = s.repo.events(id, PUBLIC).length;
    const updatedBefore = s.repo.get(id, PUBLIC)?.updatedAt;
    s.clock.advance(60_000);
    expect(s.desk.allowed(id)).toContain('plan');
    expect(unwrap(s.desk.plan(id, '2026-12-30')).plannedFor).toBe('2026-12-30');
    // No move, no mind event, no change of the node.
    expect(s.repo.events(id, PUBLIC).length).toBe(eventsBefore);
    expect(s.repo.get(id, PUBLIC)?.updatedAt).toBe(updatedBefore);
    const records = createContentDeskRecords(s.db, { clock: s.clock });
    expect(records.planOf(id)).toBe('2026-12-30');
    for (const bad of ['2026-13-01', '2026-02-30', '30/12/2026', '']) {
      const r = s.desk.plan(id, bad);
      expect(r.ok ? 'ok' : r.error.code, bad).toBe('invalid');
    }
    unwrap(s.desk.approve(id, version.id, version.hash, never));
    unwrap(s.desk.plan(id, '2026-12-31'));
    expect(records.planOf(id)).toBe('2026-12-31');
    expect(s.repo.get(id, PUBLIC)?.status).toBe('approved');
    expect(unwrap(s.desk.plan(id, null)).plannedFor).toBeNull();
    expect(records.planOf(id)).toBeNull();
    expect(s.desk.plan('nope', '2026-12-30').ok).toBe(false);
  });

  it('refuses a day for an item not yet in review', () => {
    const s = setup();
    const idea = unwrap(
      s.repo.create(
        {
          kind: 'post',
          platforms: ['x'],
          title: 'Stars',
          pitch: 'On stars',
          status: 'idea',
          origin: 'own_thought',
          source: { type: 'mind_curiosity', ref: null },
        },
        createTaint(PUBLIC),
      ),
    );
    expect(s.desk.allowed(idea.id)).not.toContain('plan');
    const r = s.desk.plan(idea.id, '2026-12-30');
    expect(r.ok ? 'ok' : r.error.code).toBe('not_allowed');
  });

  it('attaches a PNG, JPEG or WebP whose bytes match the type, replaces and removes it', () => {
    const s = setup();
    const { id } = inReview(s);
    const records = createContentDeskRecords(s.db, { clock: s.clock });
    const eventsBefore = s.repo.events(id, PUBLIC).length;
    for (const [mime, bytes] of [
      ['image/png', PNG],
      ['image/jpeg', JPEG],
      ['image/webp', WEBP],
    ] as const) {
      const r = unwrap(s.desk.attachImage(id, { mime, bytes }));
      expect(r.image).toMatchObject({ mime, size: bytes.byteLength });
      expect(records.imageBytes(id)?.bytes.equals(bytes)).toBe(true);
    }
    expect(s.repo.events(id, PUBLIC).length).toBe(eventsBefore);
    for (const [mime, bytes] of [
      ['image/gif', GIF],
      ['image/png', JPEG],
      ['image/png', Buffer.alloc(0)],
      ['image/png', Buffer.concat([PNG, Buffer.alloc(CONTENT_IMAGE_MAX_BYTES)])],
    ] as const) {
      const r = s.desk.attachImage(id, { mime, bytes });
      expect(r.ok ? 'ok' : r.error.code, mime).toBe('invalid');
    }
    expect(records.imageOf(id)?.mime).toBe('image/webp');
    expect(unwrap(s.desk.attachImage(id, null)).image).toBeNull();
    expect(records.imageOf(id)).toBeNull();
    unwrap(s.desk.decide(id, 'reject'));
    expect(s.desk.allowed(id)).not.toContain('image');
    const late = s.desk.attachImage(id, { mime: 'image/png', bytes: PNG });
    expect(late.ok ? 'ok' : late.error.code).toBe('not_allowed');
  });
});
