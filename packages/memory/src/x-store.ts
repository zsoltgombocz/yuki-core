import { z } from 'zod';
import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';

/** Why a post on X was read in: it names her, or it answers one of her posts. */
export type XPostKind = 'mention' | 'reply';

/**
 * Where a read-in post stands: `new` (she has not decided), `handled` (a
 * reply draft exists or she let it go), `opted_out` (its author asked not to
 * be read: no text kept), `gone` (deleted or no longer visible on X: no text kept).
 */
export type XPostStatus = 'new' | 'handled' | 'opted_out' | 'gone';

/** One post the X sense read in (public data from X: untrusted). */
export type XPostRecord = {
  postId: string;
  kind: XPostKind;
  authorId: string;
  authorHandle: string | null;
  /** Null once the post is gone or its author opted out. */
  text: string | null;
  conversationId: string | null;
  createdAt: string | null;
  seenAt: string;
  status: XPostStatus;
  /** The reply draft made from it, if any. */
  contentId: string | null;
  checkedAt: string | null;
};

/** The public numbers of one published post (audience data, owner-visible only). */
export type PostMetrics = {
  impressions: number | null;
  likes: number;
  reposts: number;
  replies: number;
  quotes: number;
  bookmarks: number | null;
};

/** One reading of a published content item's numbers. */
export type ContentMetricsRecord = {
  nodeId: string;
  platform: string;
  postId: string;
  status: 'ok' | 'gone';
  metrics: PostMetrics | null;
  fetchedAt: string;
};

/**
 * What the X sense keeps: read-in posts (deduplicated by post id), its poll
 * cursors, and the numbers of her published posts. X text is public but
 * untrusted; it is dropped as soon as a post is deleted or its author opted out.
 */
export interface XStore {
  /** A post already read in, if any. */
  get(postId: string): XPostRecord | undefined;
  /** Read a post in; false when its id was seen before (nothing changes then). */
  add(p: Omit<XPostRecord, 'seenAt' | 'checkedAt' | 'contentId'>): boolean;
  /** Posts she has not decided on, read in since `sinceIso`, oldest first. */
  pending(sinceIso: string, limit: number): XPostRecord[];
  /** She made a reply draft from it, or let it go. */
  markHandled(postId: string, contentId?: string): void;
  /** Deleted or not visible on X any more: its text is dropped. */
  markGone(postId: string): void;
  /** Its author is on the opt-out list now: its text is dropped. */
  markOptedOut(postId: string): void;
  /** Posts with text read in since `sinceIso` and not checked since `checkedBeforeIso`. */
  toRecheck(sinceIso: string, checkedBeforeIso: string, limit: number): XPostRecord[];
  /** Posts still in use (`new` or `handled`), whether their text is still kept or not. */
  live(limit: number): XPostRecord[];
  /** Checked on X now (still there). */
  markChecked(postIds: readonly string[]): void;
  /** Drop the text of posts read in before `beforeIso` (retention). Returns their ids. */
  pruneText(beforeIso: string): string[];
  /** Posts per status. */
  counts(): Record<XPostStatus, number>;
  cursor(name: string): string | undefined;
  setCursor(name: string, value: string): void;
  /** Record the numbers of a published item's post (or that the post is gone). */
  putMetrics(r: Omit<ContentMetricsRecord, 'fetchedAt'>): void;
  /** The numbers of one item, newest reading per post. */
  metricsOf(nodeId: string): ContentMetricsRecord[];
}

type PostRow = {
  post_id: string;
  kind: XPostKind;
  author_id: string;
  author_handle: string | null;
  text: string | null;
  conversation_id: string | null;
  created_at: string | null;
  seen_at: string;
  status: XPostStatus;
  content_id: string | null;
  checked_at: string | null;
};

const toPost = (r: PostRow): XPostRecord => ({
  postId: r.post_id,
  kind: r.kind,
  authorId: r.author_id,
  authorHandle: r.author_handle,
  text: r.text,
  conversationId: r.conversation_id,
  createdAt: r.created_at,
  seenAt: r.seen_at,
  status: r.status,
  contentId: r.content_id,
  checkedAt: r.checked_at,
});

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : null;

/** Parse stored metrics; anything malformed reads as null. */
function parseMetrics(json: string | null): PostMetrics | null {
  if (json === null) return null;
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    return {
      impressions: num(o.impressions),
      likes: num(o.likes) ?? 0,
      reposts: num(o.reposts) ?? 0,
      replies: num(o.replies) ?? 0,
      quotes: num(o.quotes) ?? 0,
      bookmarks: num(o.bookmarks),
    };
  } catch {
    return null;
  }
}

/** Her own X following list as last read (public: who her account follows). */
export type XFollowing = {
  /** When the list itself was last read (ISO). */
  readAt: string;
  /** When the following count was last checked against it (ISO); absent: at `readAt`. */
  checkedAt?: string;
  accounts: { id: string; handle: string; name: string | null }[];
};

const FOLLOWING_KEY = 'following:list';
const followingSchema = z.object({
  readAt: z.string(),
  checkedAt: z.string().optional(),
  accounts: z.array(z.object({ id: z.string(), handle: z.string(), name: z.string().nullable() })),
});

/** The following list last read, if any (no request: the stored copy). */
export function readXFollowing(store: Pick<XStore, 'cursor'>): XFollowing | undefined {
  const raw = store.cursor(FOLLOWING_KEY);
  if (raw === undefined) return undefined;
  try {
    const parsed = followingSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    const { checkedAt, ...rest } = parsed.data;
    return { ...rest, ...(checkedAt !== undefined ? { checkedAt } : {}) };
  } catch {
    return undefined;
  }
}

/** Keep a freshly read following list. */
export function writeXFollowing(store: Pick<XStore, 'setCursor'>, f: XFollowing): void {
  store.setCursor(FOLLOWING_KEY, JSON.stringify(f));
}

/** Handles (lowercase, no @) her account follows, from the stored list; empty when never read. */
export function xFollowedHandles(store: Pick<XStore, 'cursor'>): Set<string> {
  return new Set((readXFollowing(store)?.accounts ?? []).map((a) => a.handle.toLowerCase()));
}

/** Create the SQLite {@link XStore}. */
export function createXStore(db: Db, deps: { clock: Clock }): XStore {
  const now = (): string => deps.clock.now().toISOString();
  const byId = db.prepare<[string], PostRow>('SELECT * FROM x_posts WHERE post_id = ?');
  return {
    get(postId) {
      const r = byId.get(postId);
      return r ? toPost(r) : undefined;
    },
    add(p) {
      const r = db
        .prepare(
          `INSERT OR IGNORE INTO x_posts (post_id, kind, author_id, author_handle, text, conversation_id,
             created_at, seen_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          p.postId,
          p.kind,
          p.authorId,
          p.authorHandle,
          p.status === 'opted_out' || p.status === 'gone' ? null : p.text,
          p.conversationId,
          p.createdAt,
          now(),
          p.status,
        );
      return r.changes > 0;
    },
    pending(sinceIso, limit) {
      return db
        .prepare<[string, number], PostRow>(
          `SELECT * FROM x_posts WHERE status = 'new' AND seen_at >= ? ORDER BY seen_at, post_id LIMIT ?`,
        )
        .all(sinceIso, limit)
        .map(toPost);
    },
    markHandled(postId, contentId) {
      db.prepare(
        `UPDATE x_posts SET status = 'handled', content_id = coalesce(?, content_id)
         WHERE post_id = ? AND status = 'new'`,
      ).run(contentId ?? null, postId);
    },
    markGone(postId) {
      db.prepare(
        `UPDATE x_posts SET status = 'gone', text = NULL, checked_at = ? WHERE post_id = ?`,
      ).run(now(), postId);
    },
    markOptedOut(postId) {
      db.prepare(`UPDATE x_posts SET status = 'opted_out', text = NULL WHERE post_id = ?`).run(
        postId,
      );
    },
    toRecheck(sinceIso, checkedBeforeIso, limit) {
      return db
        .prepare<[string, string, number], PostRow>(
          `SELECT * FROM x_posts WHERE text IS NOT NULL AND status IN ('new', 'handled') AND seen_at >= ?
           AND (checked_at IS NULL OR checked_at < ?) ORDER BY seen_at LIMIT ?`,
        )
        .all(sinceIso, checkedBeforeIso, limit)
        .map(toPost);
    },
    live(limit) {
      return db
        .prepare<[number], PostRow>(
          "SELECT * FROM x_posts WHERE status IN ('new', 'handled') ORDER BY seen_at LIMIT ?",
        )
        .all(limit)
        .map(toPost);
    },
    markChecked(postIds) {
      const at = now();
      const st = db.prepare('UPDATE x_posts SET checked_at = ? WHERE post_id = ?');
      db.transaction(() => {
        for (const id of postIds) st.run(at, id);
      })();
    },
    pruneText(beforeIso) {
      return db.transaction(() => {
        const ids = db
          .prepare<[string], { post_id: string }>(
            'SELECT post_id FROM x_posts WHERE text IS NOT NULL AND seen_at < ?',
          )
          .all(beforeIso)
          .map((r) => r.post_id);
        db.prepare('UPDATE x_posts SET text = NULL WHERE text IS NOT NULL AND seen_at < ?').run(
          beforeIso,
        );
        return ids;
      })();
    },
    counts() {
      const out: Record<XPostStatus, number> = { new: 0, handled: 0, opted_out: 0, gone: 0 };
      for (const r of db
        .prepare<[], { status: XPostStatus; n: number }>(
          'SELECT status, count(*) AS n FROM x_posts GROUP BY status',
        )
        .all())
        out[r.status] = r.n;
      return out;
    },
    cursor(name) {
      return db
        .prepare<[string], { value: string }>('SELECT value FROM x_cursors WHERE name = ?')
        .get(name)?.value;
    },
    setCursor(name, value) {
      db.prepare(
        `INSERT INTO x_cursors (name, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(name, value, now());
    },
    putMetrics(r) {
      db.prepare(
        `INSERT INTO content_metrics (node_id, platform, post_id, status, metrics_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(node_id, platform, post_id) DO UPDATE SET status = excluded.status,
           metrics_json = excluded.metrics_json, fetched_at = excluded.fetched_at`,
      ).run(
        r.nodeId,
        r.platform,
        r.postId,
        r.status,
        r.metrics === null ? null : JSON.stringify(r.metrics),
        now(),
      );
    },
    metricsOf(nodeId) {
      return db
        .prepare<
          [string],
          {
            node_id: string;
            platform: string;
            post_id: string;
            status: 'ok' | 'gone';
            metrics_json: string | null;
            fetched_at: string;
          }
        >('SELECT * FROM content_metrics WHERE node_id = ? ORDER BY post_id')
        .all(nodeId)
        .map((r) => ({
          nodeId: r.node_id,
          platform: r.platform,
          postId: r.post_id,
          status: r.status,
          metrics: parseMetrics(r.metrics_json),
          fetchedAt: r.fetched_at,
        }));
    },
  };
}

/** The episode node a percept was recorded as (`percept:<id>`), if any. */
export function episodeOfPercept(db: Db, perceptId: string): string | undefined {
  const ref = `percept:${perceptId}`;
  return (
    db
      .prepare<[string], { id: string }>(
        "SELECT id FROM mind_nodes WHERE legacy_ref = ? AND type = 'episode'",
      )
      .get(ref)?.id ??
    db
      .prepare<[string], { id: string }>(
        "SELECT r.node_id AS id FROM mind_refs r JOIN mind_nodes n ON n.id = r.node_id WHERE r.ref_type = 'event' AND r.ref_id = ? AND n.type = 'episode' LIMIT 1",
      )
      .get(ref)?.id
  );
}

/** The percept id an episode node was recorded from (its `percept:<id>` reference), if any. */
export function perceptOfEpisode(db: Db, nodeId: string): string | undefined {
  const ref = db
    .prepare<[string], { legacy_ref: string | null }>(
      "SELECT legacy_ref FROM mind_nodes WHERE id = ? AND type = 'episode'",
    )
    .get(nodeId)?.legacy_ref;
  return ref?.startsWith('percept:') === true ? ref.slice('percept:'.length) : undefined;
}
