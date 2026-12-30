import { createHash } from 'node:crypto';
import {
  err,
  ok,
  type AppError,
  type Clock,
  type IdGenerator,
  type PersonId,
  type Result,
} from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import { z } from 'zod';
import {
  CONTENT_IMAGE_MAX_BYTES,
  createContentDeskRecords,
  isLocalDay,
  sniffContentImage,
  type ContentImageInfo,
  type ContentImageType,
} from './content-desk.js';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { createMindRepository, type MindNode, type MindOrigin } from './mind.js';
import { createProductionRepository } from './productions.js';
import {
  PUBLIC,
  canSee,
  createTaint,
  joinTaint,
  privateTo,
  visibilitySql,
  type Audience,
  type Taint,
} from './visibility.js';

/**
 * Kinds of a content item. `short_video`: video items (migrated ideas and productions).
 * `follow`: an account on X she suggests the owner follow (a link and why; no text to write).
 */
export const CONTENT_KINDS = ['post', 'thread', 'reply', 'short_video', 'follow'] as const;
/** A content kind. */
export type ContentKind = (typeof CONTENT_KINDS)[number];
/** Kinds she writes as text in this phase (the rest are reserved or made by productions). */
export const TEXT_CONTENT_KINDS = ['post', 'thread', 'reply'] as const;
/** A text kind. */
export type TextContentKind = (typeof TEXT_CONTENT_KINDS)[number];

/** Platforms a content item is made for. */
export const CONTENT_PLATFORMS = ['x', 'tiktok', 'instagram', 'youtube_shorts', 'youtube'] as const;
/** A platform. */
export type ContentPlatform = (typeof CONTENT_PLATFORMS)[number];

/** Statuses of a content item, in the order a good one goes, then the side states. */
export const CONTENT_STATUSES = [
  'idea',
  'drafting',
  'checking',
  'review',
  'revising',
  'approved',
  'published',
  'deferred',
  'rejected',
  'failed',
] as const;
/** A content status. */
export type ContentStatus = (typeof CONTENT_STATUSES)[number];

/** Where an item came from. */
export const CONTENT_SOURCES = [
  'mind_project',
  'mind_curiosity',
  'owner',
  'chat',
  'migrated',
  'x_mention',
] as const;
/** A content source type. */
export type ContentSourceType = (typeof CONTENT_SOURCES)[number];

/**
 * Every move a content item may make; anything not listed is refused, so
 * nothing reaches `approved` without the owner's review, nor `published`
 * without an approval. Video items follow their production instead.
 */
export const CONTENT_MOVES: Readonly<Record<ContentStatus, readonly ContentStatus[]>> = {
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

/**
 * The moves Yuki (her tools and the worker) may make: write a version, have it
 * checked, revise. Accepting, rejecting, approving, withdrawing and publishing
 * are the owner's alone and go through the owner's desk.
 */
export const YUKI_CONTENT_MOVES: Readonly<
  Partial<Record<ContentStatus, readonly ContentStatus[]>>
> = {
  drafting: ['checking', 'failed'],
  checking: ['review', 'revising', 'failed'],
  revising: ['checking', 'failed'],
  review: ['checking'],
};

/** Whether the move table allows `from` → `to` (staying put is not a move). */
export function contentMoveAllowed(from: ContentStatus, to: ContentStatus): boolean {
  return CONTENT_MOVES[from].includes(to);
}

/** Statuses of an item that still counts when a new one would repeat it (not rejected or failed). */
export const CONTENT_REPEAT_STATUSES: readonly ContentStatus[] = [
  'idea',
  'drafting',
  'checking',
  'review',
  'revising',
  'approved',
  'published',
  'deferred',
];

const STOP_WORDS = new Set(
  'a an and are as at be but by for from has have i in is it its me my of on or our so that the their them this to us was we what when who why will with you your'.split(
    ' ',
  ),
);

/** The content words of a text (lowercase, three letters or more, no common words). */
function contentWordsOf(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (w) => w.length >= 3 && !STOP_WORDS.has(w),
    ),
  );
}

/**
 * How much a new idea repeats an existing one, 0 to 1: the share of the smaller one's content
 * words that the other has too.
 */
export function contentOverlap(a: string, b: string): number {
  const x = contentWordsOf(a);
  const y = contentWordsOf(b);
  const small = x.size <= y.size ? x : y;
  const big = small === x ? y : x;
  if (small.size < 2) return 0;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  return shared / small.size;
}

/** At or above this {@link contentOverlap} of titles a new idea may repeat an item already there. */
export const CONTENT_REPEAT_OVERLAP = 0.5;

/**
 * The item a new post or thread idea may repeat (the same topic, still in the hub or already
 * posted), if any: their titles share half their words, or title and pitch together nearly so.
 * Words alone cannot tell a repeat from a planned series, so this only asks: the caller shows it
 * and lets her say the new one is different.
 */
export function repeatedContent(
  items: readonly ContentItem[],
  idea: { title: string; pitch: string },
): ContentItem | undefined {
  return items.find(
    (i) =>
      (i.kind === 'post' || i.kind === 'thread') &&
      CONTENT_REPEAT_STATUSES.includes(i.status) &&
      (contentOverlap(idea.title, i.title) >= CONTENT_REPEAT_OVERLAP ||
        contentOverlap(`${idea.title} ${idea.pitch}`, `${i.title} ${i.pitch}`) >= 0.45),
  );
}

/**
 * The moves of a follow candidate, all the owner's: it waits as an idea; followed
 * (recorded as `published`), set aside for later, or turned down. Nothing is written.
 */
export const FOLLOW_MOVES: Readonly<Partial<Record<ContentStatus, readonly ContentStatus[]>>> = {
  idea: ['published', 'deferred', 'rejected'],
  deferred: ['published', 'rejected'],
  published: [],
  rejected: [],
};

/** Paths of x.com that are not accounts. */
const X_NOT_ACCOUNTS = new Set([
  'home',
  'explore',
  'search',
  'notifications',
  'messages',
  'settings',
  'i',
  'intent',
  'share',
  'hashtag',
  'compose',
  'login',
  'signup',
  'tos',
  'privacy',
]);

/**
 * The profile link of an account on X (`https://x.com/<handle>`), from a profile or
 * post link on x.com or twitter.com, or a bare `@handle`; undefined when it is none.
 */
export function xProfileUrl(raw: string): string | undefined {
  const text = raw.trim();
  const bare = /^@([A-Za-z0-9_]{1,15})$/.exec(text);
  if (bare?.[1] !== undefined) return `https://x.com/${bare[1]}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.hostname.toLowerCase().replace(/^(www\.|mobile\.)/, '');
  if (host !== 'x.com' && host !== 'twitter.com') return undefined;
  const handle = url.pathname.split('/').find((p) => p !== '');
  if (handle === undefined || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return undefined;
  if (X_NOT_ACCOUNTS.has(handle.toLowerCase())) return undefined;
  return `https://x.com/${handle}`;
}

/** Statuses where an item waits for the owner. */
export const CONTENT_ATTENTION: readonly ContentStatus[] = ['idea', 'review', 'approved', 'failed'];

/** Longest post on X, in characters. */
export const X_MAX_CHARS = 280;
/** Most posts of a thread. */
export const MAX_THREAD_POSTS = 25;

/** The body of one version: what the hash covers. */
export const contentBodySchema = z.strictObject({
  kind: z.enum(CONTENT_KINDS),
  platforms: z.array(z.enum(CONTENT_PLATFORMS)).max(CONTENT_PLATFORMS.length),
  posts: z
    .array(z.strictObject({ text: z.string().min(1).max(4000) }))
    .min(1)
    .max(MAX_THREAD_POSTS),
  targetUrl: z.string().max(2048).nullable(),
  imageBrief: z.string().max(1000).nullable(),
});
/** A version body. */
export type ContentBody = z.infer<typeof contentBodySchema>;

/** What the checks said about a version (categories only, never matched text). */
export const contentChecksSchema = z.object({
  filter: z.object({
    ok: z.boolean(),
    hits: z
      .array(
        z.object({
          layer: z.enum(['blocklist', 'topic', 'private']),
          category: z.string().max(80),
        }),
      )
      .max(20),
    unchecked: z.boolean(),
  }),
  privateGuard: z.object({ ok: z.boolean() }),
  length: z.object({ ok: z.boolean(), max: z.number().int() }),
});
/** The checks of a version. */
export type ContentChecks = z.infer<typeof contentChecksSchema>;

/** One content item: a mind node of type `content` and its payload. */
export type ContentItem = {
  id: string;
  title: string;
  pitch: string;
  status: ContentStatus;
  kind: ContentKind;
  platforms: ContentPlatform[];
  source: { type: ContentSourceType; ref: string | null };
  origin: MindOrigin;
  visibility: Visibility;
  productionId: string | null;
  /** Number of the newest version (0: none yet). */
  currentVersion: number;
  /** When it last started to wait for the owner because of her (null: not since). */
  attentionAt: string | null;
  /** When outreach last named it to the owner (null: never). */
  notifiedAt: string | null;
  /** The owner's latest change request. */
  note: string | null;
  /** Revisions she made on her own in this round. */
  selfRevisions: number;
  failure: string | null;
  /** The reply's target post, for a reply. */
  targetUrl: string | null;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
};

/** One version. */
export type ContentVersion = {
  id: string;
  nodeId: string;
  n: number;
  author: 'yuki' | 'owner';
  body: ContentBody;
  hash: string;
  visibility: Visibility;
  declassifiedBy: string | null;
  checks: ContentChecks | null;
  runId: string | null;
  createdAt: string;
};

/** One approval by the owner. */
export type ContentApproval = {
  id: string;
  nodeId: string;
  versionId: string;
  hash: string;
  at: string;
  revokedAt: string | null;
  revokeReason: string | null;
};

/** One recorded publication. */
export type ContentPublication = {
  id: string;
  approvalId: string;
  platform: ContentPlatform;
  url: string;
  mode: 'manual' | 'api';
  at: string;
};

/** Who made a move. */
export type ContentActor = 'owner' | 'yuki' | 'system';

/** One entry of an item's history. */
export type ContentEvent = {
  id: number;
  ts: string;
  type: string;
  from: ContentStatus | null;
  to: ContentStatus | null;
  actor: ContentActor;
  reason: string | null;
};

/** Why a content write was refused. */
export type ContentError = AppError<
  'unknown_content' | 'not_allowed' | 'stale' | 'invalid' | 'taint_empty_intersection'
>;

/** A new item. */
export type NewContent = {
  kind: ContentKind;
  platforms: readonly ContentPlatform[];
  title: string;
  pitch: string;
  status: 'idea' | 'drafting';
  origin: MindOrigin;
  source: { type: ContentSourceType; ref: string | null };
  /** Mind nodes it comes from (`spawned_from` links). */
  from?: readonly string[];
  targetUrl?: string;
  runId?: string;
  /** Who created it (the history's actor; default from the origin). */
  actor?: ContentActor;
};

/** The fields a move may change besides the status. */
export type ContentPatch = {
  note?: string | null;
  selfRevisions?: number;
  failure?: string | null;
};

/** JSON with sorted keys and no spaces: the same body always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const o = value as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

/** SHA-256 (hex) of a version body's canonical JSON: what an approval is bound to. */
export function contentHash(body: ContentBody): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

/**
 * The length rule of a body: on X every post at most 280 characters (counted
 * as code points); a post or a reply is a single post.
 */
export function lengthCheck(body: Pick<ContentBody, 'kind' | 'posts'>): {
  ok: boolean;
  max: number;
} {
  const single = body.kind === 'post' || body.kind === 'reply';
  const ok =
    body.posts.every((p) => codePoints(p.text) <= X_MAX_CHARS) &&
    (!single || body.posts.length === 1);
  return { ok, max: X_MAX_CHARS };
}

/** Characters as X counts them roughly: code points, so an emoji is one. */
function codePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/** Hosts a publication URL on X may have. */
const X_HOSTS = new Set(['x.com', 'twitter.com']);

/** Whether a URL is an https link on X (x.com or twitter.com). */
export function isXUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    u.username === '' &&
    u.password === '' &&
    u.port === '' &&
    url.length <= 2048 &&
    !/\s/.test(url) &&
    u.pathname.length > 1 &&
    X_HOSTS.has(u.hostname)
  );
}

const dataSchema = z.object({
  kind: z.enum(CONTENT_KINDS).catch('post'),
  platforms: z.array(z.enum(CONTENT_PLATFORMS)).catch([]),
  source: z
    .object({ type: z.enum(CONTENT_SOURCES), ref: z.string().nullable() })
    .catch({ type: 'migrated', ref: null }),
  productionId: z.string().nullable().optional().catch(undefined),
  currentVersion: z.number().int().nonnegative().catch(0),
  attentionAt: z.string().nullable().optional().catch(null),
  notifiedAt: z.string().nullable().optional().catch(null),
  note: z.string().nullable().optional().catch(null),
  selfRevisions: z.number().int().nonnegative().optional().catch(0),
  failure: z.string().nullable().optional().catch(null),
  targetUrl: z.string().nullable().optional().catch(null),
  costCapUsd: z.number().positive().optional().catch(undefined),
});

/** A trimmed text, or null when it is missing or empty. */
const emptyToNull = (t: string | null | undefined): string | null => {
  const v = t?.trim();
  return v === undefined || v === '' ? null : v;
};

const isStatus = (s: string): s is ContentStatus =>
  (CONTENT_STATUSES as readonly string[]).includes(s);

/** A content item from its mind node; undefined for any other node. */
export function contentOf(n: MindNode): ContentItem | undefined {
  if (n.type !== 'content' || !isStatus(n.status)) return undefined;
  const d = dataSchema.parse(n.data);
  return {
    id: n.id,
    title: n.title,
    pitch: n.body,
    status: n.status,
    kind: d.kind,
    platforms: d.platforms,
    source: d.source,
    origin: n.origin,
    visibility: n.visibility,
    productionId: d.productionId ?? null,
    currentVersion: d.currentVersion,
    attentionAt: d.attentionAt ?? null,
    notifiedAt: d.notifiedAt ?? null,
    note: d.note ?? null,
    selfRevisions: d.selfRevisions ?? 0,
    failure: d.failure ?? null,
    targetUrl: d.targetUrl ?? null,
    runId: n.runId,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
  };
}

type VersionRow = {
  id: string;
  node_id: string;
  n: number;
  author: 'yuki' | 'owner';
  body_json: string;
  hash: string;
  visibility_json: string;
  declassified_by: string | null;
  checks_json: string | null;
  run_id: string | null;
  created_at: string;
};

type ApprovalRow = {
  id: string;
  node_id: string;
  version_id: string;
  hash: string;
  at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
};

type PublicationRow = {
  id: string;
  approval_id: string;
  platform: ContentPlatform;
  url: string;
  mode: 'manual' | 'api';
  at: string;
};

const toVersion = (r: VersionRow): ContentVersion => {
  let checks: ContentChecks | null = null;
  if (r.checks_json !== null) {
    try {
      const c = contentChecksSchema.safeParse(JSON.parse(r.checks_json));
      checks = c.success ? c.data : null;
    } catch {
      checks = null;
    }
  }
  return {
    id: r.id,
    nodeId: r.node_id,
    n: r.n,
    author: r.author,
    body: parseJsonColumn(contentBodySchema, r.body_json, 'content_versions.body_json'),
    hash: r.hash,
    visibility: parseJsonColumn(
      visibilitySchema,
      r.visibility_json,
      'content_versions.visibility_json',
    ),
    declassifiedBy: r.declassified_by,
    checks,
    runId: r.run_id,
    createdAt: r.created_at,
  };
};

const toApproval = (r: ApprovalRow): ContentApproval => ({
  id: r.id,
  nodeId: r.node_id,
  versionId: r.version_id,
  hash: r.hash,
  at: r.at,
  revokedAt: r.revoked_at,
  revokeReason: r.revoke_reason,
});

const toPublication = (r: PublicationRow): ContentPublication => ({
  id: r.id,
  approvalId: r.approval_id,
  platform: r.platform,
  url: r.url,
  mode: r.mode,
  at: r.at,
});

const eventDataSchema = z
  .object({
    status: z.string().optional(),
    prev: z.object({ status: z.string().optional() }).optional(),
    actor: z.enum(['owner', 'yuki', 'system']).optional(),
    reason: z.string().optional(),
  })
  .catch({});

/**
 * The content items Yuki works on, and every read of them. Items are mind
 * nodes of type `content` (through the mind store); their versions,
 * approvals and publications are append-only rows beside them. Every read
 * takes an audience; every write takes the run's taint, so a version written
 * in the owner's DM is private to the owner. Only Yuki's own moves are here:
 * accepting, approving, withdrawing and publishing are on the owner's desk
 * ({@link createContentOwnerDesk}), which no tool is given.
 */
export interface ContentRepository {
  /** Create an item (an idea, or straight to drafting when the owner asked for it). */
  create(input: NewContent, taint: Taint): Result<ContentItem, ContentError>;
  get(id: string, audience: Audience): ContentItem | undefined;
  /** Items the audience may see, newest change first. */
  list(
    audience: Audience,
    filter?: {
      statuses?: readonly ContentStatus[];
      kinds?: readonly ContentKind[];
      limit?: number;
    },
  ): ContentItem[];
  /**
   * Items in these statuses in every compartment, each read through its own
   * label: for the worker, which writes each one back under that same label.
   */
  listAll(statuses: readonly ContentStatus[]): ContentItem[];
  /** Items per status the audience may see. */
  counts(audience: Audience): Record<ContentStatus, number>;
  /** Items created by her own inner life since `sinceIso` (every label; a count only). */
  ownIdeasSince(sinceIso: string): number;
  /** Items waiting in `review` (every label; a count only). */
  waitingForReview(): number;
  /** One of Yuki's moves (write and check a version, revise, fail); anything else is refused. */
  move(
    id: string,
    to: ContentStatus,
    by: { actor: 'yuki' | 'system'; reason: string; runId?: string; expect?: ContentStatus },
    audience: Audience,
    taint: Taint,
    patch?: ContentPatch,
  ): Result<ContentItem, ContentError>;
  /**
   * A new version written by her, with the run's taint; the item goes to
   * `checking`. Allowed in drafting, revising and review (never on an approved item).
   */
  addVersion(
    id: string,
    input: {
      posts: readonly { text: string }[];
      imageBrief?: string | null;
      targetUrl?: string | null;
      runId?: string;
    },
    audience: Audience,
    taint: Taint,
  ): Result<{ item: ContentItem; version: ContentVersion }, ContentError>;
  /** Record the checks of a version. */
  setChecks(versionId: string, checks: ContentChecks): void;
  /** Versions the audience may see, oldest first. */
  versions(id: string, audience: Audience): ContentVersion[];
  /** The newest version, if the audience may see it. */
  currentVersion(id: string, audience: Audience): ContentVersion | undefined;
  /** Approvals of an item the audience may see (ids and hashes only), oldest first. */
  approvals(id: string, audience: Audience): ContentApproval[];
  /** Publications of an item the audience may see, oldest first. */
  publications(id: string, audience: Audience): ContentPublication[];
  /** The item's history, oldest first. */
  events(id: string, audience: Audience): ContentEvent[];
  /** Model spend of every run that worked on it (and its production). */
  costUsd(id: string): number;
  /**
   * Whether the item is new to the owner: it waits for them because of her and
   * no reply to the owner alone has carried it since (`mind_exposure`).
   */
  isNew(item: ContentItem, ownerId: PersonId): boolean;
  /** Outreach named it to the owner now (keeps its label). */
  markNotified(id: string): void;
}

/** Create the SQLite {@link ContentRepository}. */
export function createContentRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ContentRepository {
  const mind = createMindRepository(db, deps);
  const now = (): string => deps.clock.now().toISOString();
  const versionRows = db.prepare<[string], VersionRow>(
    'SELECT * FROM content_versions WHERE node_id = ? ORDER BY n',
  );

  const get = (id: string, audience: Audience): ContentItem | undefined => {
    const n = mind.get(id, audience);
    return n ? contentOf(n) : undefined;
  };

  /** Write a move (and data changes) as one node update with its event. */
  const write = (
    item: ContentItem,
    to: ContentStatus,
    by: { actor: ContentActor; reason: string; runId?: string },
    audience: Audience,
    taint: Taint,
    data: Record<string, unknown>,
    event = 'status',
  ): Result<ContentItem, ContentError> => {
    const node = mind.get(item.id, audience);
    if (!node) return err({ code: 'unknown_content', message: `no content item ${item.id}` });
    // Waiting for the owner because of her: the time it started (the "new" flag and outreach use it).
    const attention =
      to !== item.status && CONTENT_ATTENTION.includes(to)
        ? by.actor === 'owner'
          ? null
          : now()
        : item.attentionAt;
    const r = mind.updateNode(
      item.id,
      { status: to, data: { ...node.data, ...data, attentionAt: attention } },
      audience,
      taint,
      {
        event,
        reason: by.reason,
        ...(by.runId !== undefined ? { runId: by.runId } : {}),
        detail: { actor: by.actor },
      },
    );
    if (!r.ok)
      return err(
        r.error.code === 'taint_empty_intersection'
          ? { code: 'taint_empty_intersection', message: r.error.message }
          : { code: 'unknown_content', message: r.error.message },
      );
    const after = contentOf(r.value);
    return after ? ok(after) : err({ code: 'unknown_content', message: item.id });
  };

  const versions = (id: string, audience: Audience): ContentVersion[] =>
    get(id, audience)
      ? versionRows
          .all(id)
          .map(toVersion)
          .filter((v) => canSee(v.visibility, audience))
      : [];

  return {
    create(input, taint) {
      const title = input.title.trim().slice(0, 120);
      const pitch = input.pitch.trim().slice(0, 600);
      if (title === '' || pitch === '')
        return err({ code: 'invalid', message: 'a content item needs a title and a pitch' });
      if (input.kind === 'follow') {
        // A follow candidate is a link and a reason the owner decides on: never drafted.
        if (input.status !== 'idea')
          return err({ code: 'invalid', message: 'a follow candidate starts as an idea' });
        const profile = input.targetUrl !== undefined ? xProfileUrl(input.targetUrl) : undefined;
        if (profile === undefined || profile !== input.targetUrl)
          return err({ code: 'invalid', message: 'a follow candidate needs its X profile link' });
      }
      const ts = now();
      const r = db.transaction(() => {
        const made = mind.createNode(
          {
            type: 'content',
            title,
            body: pitch,
            status: input.status,
            data: {
              kind: input.kind,
              platforms: [...input.platforms],
              source: input.source,
              currentVersion: 0,
              // An idea of hers waits for the owner; one the owner asked for does not.
              attentionAt: input.status === 'idea' && input.origin !== 'owner' ? ts : null,
              notifiedAt: null,
              selfRevisions: 0,
              ...(input.targetUrl !== undefined ? { targetUrl: input.targetUrl } : {}),
            },
            origin: input.origin,
            ...(input.runId !== undefined ? { runId: input.runId } : {}),
          },
          taint,
        );
        if (!made.ok) return made;
        const label = taint.current();
        for (const from of input.from ?? [])
          if (label.ok && mind.get(from, label.value))
            mind.link(made.value.id, from, 'spawned_from', taint, input.runId);
        mind.logEvent(made.value.id, 'origin', {
          actor: input.actor ?? (input.origin === 'owner' ? 'owner' : 'yuki'),
          source: input.source.type,
        });
        return made;
      })();
      if (!r.ok) return err({ code: 'taint_empty_intersection', message: r.error.message });
      const label = taint.current();
      const item = label.ok ? get(r.value.id, label.value) : undefined;
      return item ? ok(item) : err({ code: 'unknown_content', message: r.value.id });
    },

    get,

    list(audience, filter = {}) {
      const v = visibilitySql('visibility_json', audience);
      const where = ["type = 'content'", v.sql];
      const params: (string | number)[] = [...v.params];
      if (filter.statuses && filter.statuses.length > 0) {
        where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
        params.push(...filter.statuses);
      }
      if (filter.kinds && filter.kinds.length > 0) {
        where.push(
          `json_extract(data_json, '$.kind') IN (${filter.kinds.map(() => '?').join(',')})`,
        );
        params.push(...filter.kinds);
      }
      params.push(filter.limit ?? 200);
      return db
        .prepare<(string | number)[], { id: string }>(
          `SELECT id FROM mind_nodes WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
        )
        .all(...params)
        .flatMap((r) => {
          const item = get(r.id, audience);
          return item ? [item] : [];
        });
    },

    listAll(statuses) {
      if (statuses.length === 0) return [];
      return db
        .prepare<string[], { id: string; visibility_json: string }>(
          `SELECT id, visibility_json FROM mind_nodes WHERE type = 'content' AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY updated_at, rowid`,
        )
        .all(...statuses)
        .flatMap((r) => {
          const label = visibilitySchema.safeParse(JSON.parse(r.visibility_json));
          const item = label.success ? get(r.id, label.data) : undefined;
          return item ? [item] : [];
        });
    },

    counts(audience) {
      const v = visibilitySql('visibility_json', audience);
      const out = Object.fromEntries(CONTENT_STATUSES.map((s) => [s, 0])) as Record<
        ContentStatus,
        number
      >;
      for (const r of db
        .prepare<string[], { status: string; n: number }>(
          `SELECT status, count(*) AS n FROM mind_nodes WHERE type = 'content' AND ${v.sql} GROUP BY status`,
        )
        .all(...v.params))
        if (isStatus(r.status)) out[r.status] = r.n;
      return out;
    },

    ownIdeasSince(sinceIso) {
      return (
        db
          .prepare<[string], { n: number }>(
            "SELECT count(*) AS n FROM mind_nodes WHERE type = 'content' AND origin = 'own_thought' AND created_at >= ?",
          )
          .get(sinceIso)?.n ?? 0
      );
    },

    waitingForReview() {
      return (
        db
          .prepare<[], { n: number }>(
            "SELECT count(*) AS n FROM mind_nodes WHERE type = 'content' AND status = 'review'",
          )
          .get()?.n ?? 0
      );
    },

    move(id, to, by, audience, taint, patch = {}) {
      const item = get(id, audience);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (by.expect !== undefined && item.status !== by.expect)
        return err({ code: 'stale', message: `item ${id} is ${item.status}, not ${by.expect}` });
      if (item.productionId !== null || item.kind === 'short_video')
        return err({ code: 'not_allowed', message: 'a video item follows its production' });
      if (item.kind === 'follow')
        return err({ code: 'not_allowed', message: 'the owner decides on a follow candidate' });
      if (to !== item.status && !(YUKI_CONTENT_MOVES[item.status] ?? []).includes(to))
        return err({
          code: 'not_allowed',
          message: `she cannot move an item from ${item.status} to ${to}`,
        });
      return write(item, to, by, audience, taint, patch);
    },

    addVersion(id, input, audience, taint) {
      const item = get(id, audience);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (item.kind === 'short_video' || item.productionId !== null)
        return err({ code: 'not_allowed', message: 'a video item is written by its production' });
      if (item.kind === 'follow')
        return err({ code: 'not_allowed', message: 'a follow candidate has no text' });
      if (!(YUKI_CONTENT_MOVES[item.status] ?? []).includes('checking'))
        return err({
          code: 'not_allowed',
          message: `a version can be written in drafting, revising or review, not in ${item.status}`,
        });
      const body = contentBodySchema.safeParse({
        kind: item.kind,
        platforms: item.platforms,
        posts: input.posts.map((p) => ({ text: p.text.trim() })),
        targetUrl: input.targetUrl ?? item.targetUrl,
        imageBrief: emptyToNull(input.imageBrief),
      });
      if (!body.success) return err({ code: 'invalid', message: 'the version is not valid' });
      const run = taint.current();
      if (!run.ok) return err({ code: 'taint_empty_intersection', message: run.error.message });
      // A version is as strict as the item and the run that wrote it.
      const label = joinTaint(item.visibility, run.value);
      if (!label.ok) return err({ code: 'taint_empty_intersection', message: label.error.message });
      const versionId = deps.ids();
      const n = item.currentVersion + 1;
      const ts = now();
      return db.transaction(
        (): Result<{ item: ContentItem; version: ContentVersion }, ContentError> => {
          db.prepare(
            `INSERT INTO content_versions (id, node_id, n, author, body_json, hash, visibility_json, run_id, created_at)
           VALUES (?, ?, ?, 'yuki', ?, ?, ?, ?, ?)`,
          ).run(
            versionId,
            id,
            n,
            JSON.stringify(body.data),
            contentHash(body.data),
            JSON.stringify(label.value),
            input.runId ?? null,
            ts,
          );
          const moved = write(
            item,
            'checking',
            {
              actor: 'yuki',
              reason: `version ${String(n)} written`,
              ...(input.runId !== undefined ? { runId: input.runId } : {}),
            },
            audience,
            createTaint(label.value),
            { currentVersion: n },
            'version',
          );
          if (!moved.ok) throw new Error(moved.error.message);
          const row = db
            .prepare<[string], VersionRow>('SELECT * FROM content_versions WHERE id = ?')
            .get(versionId);
          if (!row) throw new Error(`version ${versionId} vanished`);
          return ok({ item: moved.value, version: toVersion(row) });
        },
      )();
    },

    setChecks(versionId, checks) {
      db.prepare('UPDATE content_versions SET checks_json = ? WHERE id = ?').run(
        JSON.stringify(contentChecksSchema.parse(checks)),
        versionId,
      );
    },

    versions,

    currentVersion(id, audience) {
      const item = get(id, audience);
      if (!item || item.currentVersion === 0) return undefined;
      return versions(id, audience).find((v) => v.n === item.currentVersion);
    },

    approvals(id, audience) {
      if (!get(id, audience)) return [];
      return db
        .prepare<[string], ApprovalRow>(
          'SELECT * FROM content_approvals WHERE node_id = ? ORDER BY at, rowid',
        )
        .all(id)
        .map(toApproval);
    },

    publications(id, audience) {
      if (!get(id, audience)) return [];
      return db
        .prepare<[string], PublicationRow>(
          `SELECT p.* FROM content_publications p JOIN content_approvals a ON a.id = p.approval_id
           WHERE a.node_id = ? ORDER BY p.at, p.rowid`,
        )
        .all(id)
        .map(toPublication);
    },

    events(id, audience) {
      const item = get(id, audience);
      if (!item) return [];
      const actorOf = (origin: MindOrigin): ContentActor =>
        origin === 'owner' ? 'owner' : origin === 'migrated' ? 'system' : 'yuki';
      return db
        .prepare<[string], { id: number; ts: string; type: string; data_json: string }>(
          "SELECT id, ts, type, data_json FROM mind_events WHERE node_id = ? AND type <> 'origin' ORDER BY id",
        )
        .all(id)
        .map((e) => {
          let raw: unknown = {};
          try {
            raw = JSON.parse(e.data_json);
          } catch {
            raw = {};
          }
          const d = eventDataSchema.parse(raw);
          const to = d.status !== undefined && isStatus(d.status) ? d.status : null;
          const from =
            d.prev?.status !== undefined && isStatus(d.prev.status) ? d.prev.status : null;
          const move = e.type !== 'created' && from !== null && to !== null && from !== to;
          return {
            id: e.id,
            ts: e.ts,
            // Every move is a `status` entry with from and to (an approval, a withdrawal, a new
            // version say what in the reason); other entries carry only their name.
            type: move ? 'status' : e.type,
            from: move ? from : null,
            to: move ? to : null,
            actor: d.actor ?? (e.type === 'created' ? actorOf(item.origin) : 'system'),
            reason: d.reason ?? null,
          };
        });
    },

    costUsd(id) {
      const r = db
        .prepare<[string, string], { cost: number | null }>(
          `SELECT sum(cost_usd) AS cost FROM llm_calls WHERE run_id IN (
             SELECT run_id FROM content_versions WHERE node_id = ? AND run_id IS NOT NULL
             UNION SELECT run_id FROM mind_events WHERE node_id = ? AND run_id IS NOT NULL)`,
        )
        .get(id, id);
      const row = db
        .prepare<[string], { data_json: string }>('SELECT data_json FROM mind_nodes WHERE id = ?')
        .get(id);
      let production = 0;
      if (row) {
        let raw: unknown = {};
        try {
          raw = JSON.parse(row.data_json);
        } catch {
          raw = {};
        }
        const d = dataSchema.safeParse(raw);
        const pid = d.success ? d.data.productionId : undefined;
        if (pid !== undefined && pid !== null)
          production = createProductionRepository(db, deps).costUsd(pid);
      }
      return (r?.cost ?? 0) + production;
    },

    isNew(item, ownerId) {
      if (item.attentionAt === null || !CONTENT_ATTENTION.includes(item.status)) return false;
      const owner = JSON.stringify(privateTo(ownerId));
      const rows = db
        .prepare<[string, string], { visibility_json: string }>(
          `SELECT e.visibility_json FROM mind_exposure e
           WHERE e.ts >= ? AND e.node_ids_json IS NOT NULL
             AND EXISTS (SELECT 1 FROM json_each(e.node_ids_json) j WHERE j.value = ?)`,
        )
        .all(item.attentionAt, item.id);
      // Only a reply to the owner alone counts as having told them.
      return !rows.some((r) => {
        try {
          const v = visibilitySchema.safeParse(JSON.parse(r.visibility_json));
          return v.success && JSON.stringify(v.data) === owner;
        } catch {
          return false;
        }
      });
    },

    markNotified(id) {
      const row = db
        .prepare<[string], { visibility_json: string }>(
          "SELECT visibility_json FROM mind_nodes WHERE id = ? AND type = 'content'",
        )
        .get(id);
      if (!row) return;
      const label = parseJsonColumn(
        visibilitySchema,
        row.visibility_json,
        'mind_nodes.visibility_json',
      );
      const n = mind.get(id, label);
      if (!n) return;
      mind.updateNode(id, { data: { ...n.data, notifiedAt: now() } }, label, createTaint(label), {
        event: 'notified',
        detail: { actor: 'system' },
      });
    },
  };
}

/** What the owner may do with an item now. */
export type ContentAction =
  | 'accept'
  | 'defer'
  | 'approve'
  | 'changes'
  | 'reject'
  | 'edit'
  | 'withdraw'
  | 'publish'
  | 'plan'
  | 'image';

/** Statuses in which the owner may plan the day of posting. */
export const CONTENT_PLAN_STATUSES: readonly ContentStatus[] = ['review', 'approved'];

/** The owner's decision on an item. */
export type ContentDecision = 'accept' | 'defer' | 'reject' | 'changes' | 'withdraw';

/**
 * The owner's desk: the only place where an item is accepted, approved
 * (which declassifies a private version), withdrawn, edited by the owner or
 * recorded as published. Used by the owner's admin path (`yukictl content`),
 * never given to her tools or her background runs.
 */
export interface ContentOwnerDesk {
  /** An item on the owner's own topic: public, straight to drafting. */
  create(input: {
    kind: TextContentKind;
    platforms: readonly ContentPlatform[];
    title: string;
    pitch: string;
  }): Result<ContentItem, ContentError>;
  /** Accept, defer or reject an idea; ask for changes (a note is required); withdraw an approval. */
  decide(id: string, decision: ContentDecision, note?: string): Result<ContentItem, ContentError>;
  /**
   * Approve exactly the version shown: its id must be the current version and
   * its hash must match (else `stale`); the length rule must hold and the text
   * must not repeat private texts (`isPrivate`). A private version becomes public.
   */
  approve(
    id: string,
    versionId: string,
    hash: string,
    isPrivate: (text: string) => boolean,
  ): Result<{ item: ContentItem; approval: ContentApproval }, ContentError>;
  /** The owner's own text as a new version on top of the current one; revokes an approval. */
  edit(
    id: string,
    baseVersionId: string,
    input: { posts: readonly { text: string }[]; targetUrl?: string; imageBrief?: string },
  ): Result<{ item: ContentItem; version: ContentVersion }, ContentError>;
  /**
   * Record where an approved version went out. Recording the same approval and
   * platform again returns the first publication (`existing`).
   */
  publish(
    id: string,
    approvalId: string,
    platform: ContentPlatform,
    url: string,
  ): Result<
    { item: ContentItem; publication: ContentPublication; existing: boolean },
    ContentError
  >;
  /**
   * Plan the local day the owner means to post the item (`YYYY-MM-DD`, in review or
   * approved), or clear it (null, in any status). The owner's own note: no move, nothing
   * in her mind.
   */
  plan(
    id: string,
    day: string | null,
  ): Result<{ item: ContentItem; plannedFor: string | null }, ContentError>;
  /**
   * Attach the picture the owner made for the item (PNG, JPEG or WebP, the bytes must be
   * the declared type, at most {@link CONTENT_IMAGE_MAX_BYTES}), replacing an earlier one,
   * or remove it (null). Not on a video item or a rejected one.
   */
  attachImage(
    id: string,
    image: { mime: string; bytes: Buffer } | null,
  ): Result<{ item: ContentItem; image: ContentImageInfo | null }, ContentError>;
  /** What the owner may do with the item now. */
  allowed(id: string): ContentAction[];
}

/** Create the owner's {@link ContentOwnerDesk}. */
export function createContentOwnerDesk(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ContentOwnerDesk {
  const repo = createContentRepository(db, deps);
  const mind = createMindRepository(db, deps);
  const records = createContentDeskRecords(db, deps);
  const now = (): string => deps.clock.now().toISOString();

  /** The owner sees every compartment: an item read through its own label. */
  const load = (id: string): ContentItem | undefined => {
    const label = mind.labelOf(id);
    return label ? repo.get(id, label) : undefined;
  };

  /** One owner move along {@link CONTENT_MOVES}, with data changes, as one event. */
  const ownerMove = (
    item: ContentItem,
    to: ContentStatus,
    reason: string,
    data: Record<string, unknown> = {},
    event = 'status',
  ): Result<ContentItem, ContentError> => {
    const allowed =
      item.kind === 'follow'
        ? (FOLLOW_MOVES[item.status] ?? []).includes(to)
        : contentMoveAllowed(item.status, to);
    if (to !== item.status && !allowed)
      return err({
        code: 'not_allowed',
        message: `an item cannot go from ${item.status} to ${to}`,
      });
    const node = mind.get(item.id, item.visibility);
    if (!node) return err({ code: 'unknown_content', message: item.id });
    const r = mind.updateNode(
      item.id,
      {
        status: to,
        data: {
          ...node.data,
          ...data,
          // The owner's own moves never make the item "new" to them.
          ...(to !== item.status ? { attentionAt: null } : {}),
        },
      },
      item.visibility,
      createTaint(item.visibility),
      { event, reason: reason.slice(0, 300), detail: { actor: 'owner' } },
    );
    if (!r.ok) return err({ code: 'unknown_content', message: r.error.message });
    const after = contentOf(r.value);
    return after ? ok(after) : err({ code: 'unknown_content', message: item.id });
  };

  const activeApproval = (id: string): ContentApproval | undefined =>
    repo
      .approvals(id, mind.labelOf(id) ?? PUBLIC)
      .filter((a) => a.revokedAt === null)
      .at(-1);

  const revoke = (id: string, reason: string): void => {
    db.prepare(
      'UPDATE content_approvals SET revoked_at = ?, revoke_reason = ? WHERE node_id = ? AND revoked_at IS NULL',
    ).run(now(), reason.slice(0, 300), id);
  };

  const isVideo = (item: ContentItem): boolean =>
    item.kind === 'short_video' || item.productionId !== null;

  return {
    create(input) {
      return repo.create(
        {
          kind: input.kind,
          platforms: input.platforms,
          title: input.title,
          pitch: input.pitch,
          status: 'drafting',
          origin: 'owner',
          source: { type: 'owner', ref: null },
          actor: 'owner',
        },
        createTaint(PUBLIC),
      );
    },

    decide(id, decision, note) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      const text = note?.trim().slice(0, 2000) ?? '';
      if (item.kind === 'follow') {
        // Accepting a follow candidate records that the owner followed the account.
        if (decision === 'accept')
          return ownerMove(item, 'published', 'the owner followed the account', {
            ...(text !== '' ? { note: text } : {}),
          });
        if (decision === 'defer') return ownerMove(item, 'deferred', 'the owner set it aside');
        if (decision === 'reject')
          return ownerMove(
            item,
            'rejected',
            `the owner turned it down${text !== '' ? `: ${text}` : ''}`,
          );
        return err({
          code: 'not_allowed',
          message: `${decision} does not apply to a follow candidate`,
        });
      }
      if (isVideo(item)) {
        // Video items are decided as ideas here; their production does the rest.
        if (item.status !== 'idea' && item.status !== 'deferred')
          return err({
            code: 'not_allowed',
            message: 'a video item in production is handled on the Productions page',
          });
        if (decision === 'defer' && item.status === 'idea')
          return ownerMove(item, 'deferred', 'the owner deferred it');
        if (decision === 'reject')
          return ownerMove(
            item,
            'rejected',
            `the owner rejected it${text !== '' ? `: ${text}` : ''}`,
          );
        if (decision !== 'accept')
          return err({
            code: 'not_allowed',
            message: `${decision} does not apply to a video idea`,
          });
        if (item.visibility.kind !== 'public')
          return err({ code: 'not_allowed', message: 'a private idea cannot become a video' });
        const project = item.source.ref;
        if (project === null || !mind.get(project, PUBLIC))
          return err({
            code: 'not_allowed',
            message: 'the idea has no public project to make it from',
          });
        const p = createProductionRepository(db, deps).create({
          projectId: project,
          title: item.title,
          pitch: item.pitch,
          origin: { node: project, content: item.id },
          contentId: item.id,
        });
        if (!p.ok) return err({ code: 'not_allowed', message: p.error.message });
        const after = load(id);
        return after ? ok(after) : err({ code: 'unknown_content', message: id });
      }
      switch (decision) {
        case 'accept':
          if (item.status !== 'idea' && item.status !== 'deferred')
            return err({
              code: 'not_allowed',
              message: `only an idea can be accepted (it is ${item.status})`,
            });
          return ownerMove(item, 'drafting', 'the owner accepted it', {
            ...(text !== '' ? { note: text } : {}),
          });
        case 'defer':
          if (item.status !== 'idea')
            return err({
              code: 'not_allowed',
              message: `only an idea can be deferred (it is ${item.status})`,
            });
          return ownerMove(item, 'deferred', 'the owner deferred it');
        case 'reject':
          return ownerMove(
            item,
            'rejected',
            `the owner rejected it${text !== '' ? `: ${text}` : ''}`,
          );
        case 'changes':
          if (text === '') return err({ code: 'invalid', message: 'say what should change' });
          if (item.status !== 'review' && item.status !== 'failed')
            return err({ code: 'not_allowed', message: `nothing to change in ${item.status}` });
          return ownerMove(item, 'revising', `the owner asked for changes: ${text}`, {
            note: text,
            selfRevisions: 0,
            failure: null,
          });
        case 'withdraw': {
          if (item.status !== 'approved')
            return err({
              code: 'not_allowed',
              message: `only an approved item can be withdrawn (it is ${item.status})`,
            });
          return db.transaction(() => {
            revoke(id, text !== '' ? `withdrawn: ${text}` : 'withdrawn by the owner');
            return ownerMove(item, 'review', 'the owner withdrew the approval', {}, 'revoked');
          })();
        }
      }
    },

    approve(id, versionId, hash, isPrivate) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (isVideo(item))
        return err({ code: 'not_allowed', message: 'a video is approved on the Productions page' });
      if (item.status !== 'review')
        return err({
          code: 'not_allowed',
          message: `only an item in review can be approved (it is ${item.status})`,
        });
      const current = repo.currentVersion(id, item.visibility);
      if (current?.id !== versionId)
        return err({ code: 'stale', message: 'that is not the current version any more' });
      const actual = contentHash(current.body);
      if (actual !== current.hash || actual !== hash)
        return err({ code: 'stale', message: 'the version changed since it was shown' });
      if (!lengthCheck(current.body).ok)
        return err({
          code: 'not_allowed',
          message: `a post is longer than ${String(X_MAX_CHARS)} characters`,
        });
      const texts = current.body.posts.map((p) => p.text);
      if (texts.some((t) => isPrivate(t)) || isPrivate(texts.join('\n')))
        return err({
          code: 'not_allowed',
          message: 'the text repeats words from a private conversation or memory: edit it first',
        });
      // Approval makes the item public as a whole: what goes public besides the posts
      // (the title, the pitch, the picture brief) passes the same guard first.
      if (item.visibility.kind !== 'public' || current.visibility.kind !== 'public') {
        const around = [item.title, item.pitch, current.body.imageBrief ?? ''].filter(
          (t) => t.trim() !== '',
        );
        if (around.some((t) => isPrivate(t)) || isPrivate(around.join('\n')))
          return err({
            code: 'not_allowed',
            message:
              'the title, the pitch or the picture brief repeats words from a private conversation or memory',
          });
      }
      const approvalId = deps.ids();
      const ts = now();
      return db.transaction(
        (): Result<{ item: ContentItem; approval: ContentApproval }, ContentError> => {
          db.prepare(
            "INSERT INTO content_approvals (id, node_id, version_id, hash, by, at) VALUES (?, ?, ?, ?, 'owner', ?)",
          ).run(approvalId, id, versionId, actual, ts);
          // The owner's approval is the only thing that declassifies: the version and the item go public.
          if (current.visibility.kind !== 'public' || item.visibility.kind !== 'public') {
            const pub = JSON.stringify(PUBLIC);
            db.prepare(
              "UPDATE content_versions SET visibility_json = ?, declassified_by = 'owner' WHERE id = ?",
            ).run(pub, versionId);
            db.prepare('UPDATE mind_nodes SET visibility_json = ? WHERE id = ?').run(pub, id);
            mind.logEvent(id, 'declassified', { actor: 'owner', version: current.n });
          }
          const declassified = load(id);
          if (!declassified) throw new Error(`item ${id} vanished`);
          const moved = ownerMove(
            declassified,
            'approved',
            `the owner approved version ${String(current.n)}`,
            {},
            'approved',
          );
          if (!moved.ok) throw new Error(moved.error.message);
          return ok({
            item: moved.value,
            approval: {
              id: approvalId,
              nodeId: id,
              versionId,
              hash: actual,
              at: ts,
              revokedAt: null,
              revokeReason: null,
            },
          });
        },
      )();
    },

    edit(id, baseVersionId, input) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (isVideo(item))
        return err({ code: 'not_allowed', message: 'a video is edited on the Productions page' });
      if (!['review', 'approved', 'revising', 'failed'].includes(item.status))
        return err({ code: 'not_allowed', message: `the item cannot be edited in ${item.status}` });
      const base = repo.currentVersion(id, item.visibility);
      if (base?.id !== baseVersionId)
        return err({ code: 'stale', message: 'the item has a newer version than the one edited' });
      const body = contentBodySchema.safeParse({
        kind: item.kind,
        platforms: item.platforms,
        posts: input.posts.map((p) => ({ text: p.text.trim() })),
        targetUrl: input.targetUrl ?? base.body.targetUrl,
        imageBrief: input.imageBrief?.trim() ?? base.body.imageBrief,
      });
      if (!body.success)
        return err({ code: 'invalid', message: 'the edited version is not valid' });
      if (body.data.targetUrl !== null && item.kind === 'reply' && !isXUrl(body.data.targetUrl))
        return err({ code: 'invalid', message: 'the reply target must be a post on X' });
      const versionId = deps.ids();
      const n = item.currentVersion + 1;
      const ts = now();
      return db.transaction(
        (): Result<{ item: ContentItem; version: ContentVersion }, ContentError> => {
          let current = item;
          // Any change after approval revokes it: back to review, then checked again.
          if (current.status === 'approved') {
            revoke(id, 'the owner edited the approved text');
            const back = ownerMove(
              current,
              'review',
              'the owner edited the approved text',
              {},
              'revoked',
            );
            if (!back.ok) throw new Error(back.error.message);
            current = back.value;
          }
          if (current.status === 'failed') {
            const back = ownerMove(current, 'revising', 'the owner edited it');
            if (!back.ok) throw new Error(back.error.message);
            current = back.value;
          }
          // The owner's edit is never looser than what it was edited from; approval declassifies.
          db.prepare(
            `INSERT INTO content_versions (id, node_id, n, author, body_json, hash, visibility_json, run_id, created_at)
           VALUES (?, ?, ?, 'owner', ?, ?, ?, NULL, ?)`,
          ).run(
            versionId,
            id,
            n,
            JSON.stringify(body.data),
            contentHash(body.data),
            JSON.stringify(base.visibility),
            ts,
          );
          const moved = ownerMove(
            current,
            'checking',
            `the owner wrote version ${String(n)}`,
            { currentVersion: n, selfRevisions: 0, failure: null },
            'version',
          );
          if (!moved.ok) throw new Error(moved.error.message);
          const v = repo.currentVersion(id, moved.value.visibility);
          if (!v) throw new Error(`version ${versionId} vanished`);
          return ok({ item: moved.value, version: v });
        },
      )();
    },

    publish(id, approvalId, platform, url) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      const existing = db
        .prepare<[string, string, string], PublicationRow>(
          `SELECT p.* FROM content_publications p JOIN content_approvals a ON a.id = p.approval_id
           WHERE p.approval_id = ? AND p.platform = ? AND a.node_id = ?`,
        )
        .get(approvalId, platform, id);
      // Recording it again returns what was recorded first.
      if (existing) return ok({ item, publication: toPublication(existing), existing: true });
      if (platform === 'x' && !isXUrl(url))
        return err({
          code: 'invalid',
          message: 'the URL must be an https link on x.com or twitter.com',
        });
      if (!item.platforms.includes(platform))
        return err({ code: 'not_allowed', message: `the item is not made for ${platform}` });
      if (item.status !== 'approved')
        return err({
          code: 'not_allowed',
          message: `only an approved item can be published (it is ${item.status})`,
        });
      const approval = repo.approvals(id, item.visibility).find((a) => a.id === approvalId);
      if (!approval) return err({ code: 'not_allowed', message: 'no such approval of this item' });
      if (approval.revokedAt !== null)
        return err({ code: 'stale', message: 'that approval was withdrawn' });
      const version = repo.versions(id, item.visibility).find((v) => v.id === approval.versionId);
      // The text going out is exactly the approved one, and public.
      if (!version || contentHash(version.body) !== approval.hash || version.hash !== approval.hash)
        return err({ code: 'stale', message: 'the approved text changed' });
      if (version.visibility.kind !== 'public')
        return err({ code: 'not_allowed', message: 'the approved version is not public' });
      const publicationId = deps.ids();
      const ts = now();
      return db.transaction(
        (): Result<
          { item: ContentItem; publication: ContentPublication; existing: boolean },
          ContentError
        > => {
          db.prepare(
            "INSERT INTO content_publications (id, approval_id, platform, url, mode, at) VALUES (?, ?, ?, ?, 'manual', ?)",
          ).run(publicationId, approvalId, platform, url, ts);
          const done = new Set(
            db
              .prepare<[string], { platform: string }>(
                'SELECT platform FROM content_publications WHERE approval_id = ?',
              )
              .all(approvalId)
              .map((r) => r.platform),
          );
          let after = item;
          if (item.platforms.every((p) => done.has(p))) {
            const moved = ownerMove(
              item,
              'published',
              `the owner posted it (${platform})`,
              {},
              'published',
            );
            if (!moved.ok) throw new Error(moved.error.message);
            after = moved.value;
          } else mind.logEvent(id, 'published', { actor: 'owner', platform });
          return ok({
            item: after,
            publication: { id: publicationId, approvalId, platform, url, mode: 'manual', at: ts },
            existing: false,
          });
        },
      )();
    },

    plan(id, day) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (isVideo(item))
        return err({ code: 'not_allowed', message: 'a video item is planned on its production' });
      if (day === null) {
        records.setPlan(id, null);
        return ok({ item, plannedFor: null });
      }
      if (!isLocalDay(day)) return err({ code: 'invalid', message: 'the day must be YYYY-MM-DD' });
      if (!CONTENT_PLAN_STATUSES.includes(item.status))
        return err({
          code: 'not_allowed',
          message: `only an item in review or approved can be planned (it is ${item.status})`,
        });
      records.setPlan(id, day);
      return ok({ item, plannedFor: day });
    },

    attachImage(id, image) {
      const item = load(id);
      if (!item) return err({ code: 'unknown_content', message: `no content item ${id}` });
      if (isVideo(item))
        return err({ code: 'not_allowed', message: 'a video item has no attached picture' });
      if (image === null) {
        records.setImage(id, null);
        return ok({ item, image: null });
      }
      if (item.status === 'rejected')
        return err({ code: 'not_allowed', message: 'a rejected item takes no picture' });
      if (image.bytes.byteLength === 0 || image.bytes.byteLength > CONTENT_IMAGE_MAX_BYTES)
        return err({
          code: 'invalid',
          message: `the picture must be at most ${String(CONTENT_IMAGE_MAX_BYTES)} bytes`,
        });
      const actual = sniffContentImage(image.bytes);
      if (actual === undefined || actual !== image.mime)
        return err({ code: 'invalid', message: 'the picture must be a PNG, JPEG or WebP file' });
      const mime: ContentImageType = actual;
      records.setImage(id, { mime, bytes: image.bytes });
      return ok({ item, image: records.imageOf(id) });
    },

    allowed(id) {
      const item = load(id);
      if (!item) return [];
      // A follow candidate: followed (accept), later (defer) or not (reject); nothing else.
      if (item.kind === 'follow')
        return item.status === 'idea'
          ? ['accept', 'defer', 'reject']
          : item.status === 'deferred'
            ? ['accept', 'reject']
            : [];
      if (isVideo(item))
        return item.status === 'idea'
          ? ['accept', 'defer', 'reject']
          : item.status === 'deferred'
            ? ['accept', 'reject']
            : [];
      const current = repo.currentVersion(id, item.visibility);
      const approvable =
        current !== undefined &&
        lengthCheck(current.body).ok &&
        (current.checks === null || current.checks.privateGuard.ok);
      // The owner's own notes beside the moves: the planned day, the picture.
      const notes: ContentAction[] = [
        ...(CONTENT_PLAN_STATUSES.includes(item.status) ? (['plan'] as const) : []),
        ...(item.status !== 'rejected' ? (['image'] as const) : []),
      ];
      const moves = ((): ContentAction[] => {
        switch (item.status) {
          case 'idea':
            return ['accept', 'defer', 'reject'];
          case 'deferred':
            return ['accept', 'reject'];
          case 'drafting':
            return ['reject'];
          case 'checking':
            return [];
          case 'revising':
            return current ? ['edit', 'reject'] : ['reject'];
          case 'review':
            return [...(approvable ? (['approve'] as const) : []), 'changes', 'edit', 'reject'];
          case 'approved':
            return activeApproval(id) ? ['publish', 'withdraw', 'edit'] : ['withdraw', 'edit'];
          case 'failed':
            return current ? ['changes', 'edit', 'reject'] : ['changes', 'reject'];
          case 'published':
          case 'rejected':
            return [];
        }
      })();
      return [...moves, ...notes];
    },
  };
}
