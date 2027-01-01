import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import type { PostMetrics } from '@yuki/memory';

/** A user on X (public). */
export type XUser = {
  id: string;
  username: string;
  /** How many accounts the user follows (`public_metrics.following_count`), when X said. */
  followingCount?: number;
};

/** A post on X as read (public data, untrusted). */
export type XPost = {
  id: string;
  authorId: string;
  /** The author's handle, when the answer carried it. */
  authorHandle: string | null;
  text: string;
  createdAt: string | null;
  conversationId: string | null;
  inReplyToUserId: string | null;
  metrics: PostMetrics | null;
};

/** One page of posts. */
export type XPage = {
  posts: XPost[];
  /** The newest post id of the page (the next `since_id`). */
  newestId?: string;
  /** Asked-for ids the answer says do not exist or cannot be seen (deleted, protected). */
  missing: string[];
};

/** What one request cost to make: the counts X bills by. */
export type XCall = {
  /** The endpoint, without ids (e.g. `users/:id/mentions`). */
  endpoint: string;
  status: number | null;
  latencyMs: number;
  /** Posts the answer carried. */
  posts: number;
  /** Users the answer carried (lookups and expansions). */
  users: number;
};

/** Why a request to X failed. */
export type XError = AppError<
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'payment_required'
  | 'server_error'
  | 'unreachable'
  | 'invalid'
  | 'failed'
>;

/** A request's answer together with what it cost to make. */
export type XAnswer<T> = { call: XCall; result: Result<T, XError> };

/**
 * The X API, read-only (v2, the app's bearer token). Nothing here can post,
 * like, follow or send a message.
 */
export interface XClient {
  /** A user by handle (`GET /2/users/by/username/:username`). */
  userByHandle(handle: string, signal?: AbortSignal): Promise<XAnswer<XUser>>;
  /** Posts that mention a user (`GET /2/users/:id/mentions`). */
  mentions(
    userId: string,
    o: { sinceId?: string; max: number },
    signal?: AbortSignal,
  ): Promise<XAnswer<XPage>>;
  /** A user's own recent posts with their public numbers (`GET /2/users/:id/tweets`). */
  userPosts(
    userId: string,
    o: { sinceId?: string; max: number },
    signal?: AbortSignal,
  ): Promise<XAnswer<XPage>>;
  /** Recent posts matching a query, last 7 days (`GET /2/tweets/search/recent`). */
  search(
    query: string,
    o: { sinceId?: string; max: number },
    signal?: AbortSignal,
  ): Promise<XAnswer<XPage>>;
  /** Posts by id, up to 100 (`GET /2/tweets?ids=`); ids that are gone come back in `missing`. */
  posts(ids: readonly string[], signal?: AbortSignal): Promise<XAnswer<XPage>>;
  /** One page of the accounts a user follows (`GET /2/users/:id/following`, up to 1000). */
  following(
    userId: string,
    o: { max: number; paginationToken?: string },
    signal?: AbortSignal,
  ): Promise<XAnswer<XFollowingPage>>;
}

/** One page of a following list. */
export type XFollowingPage = {
  users: { id: string; username: string; name: string | null }[];
  /** The token of the next page, when there is one. */
  next?: string;
};

const followingAnswerSchema = z.object({
  data: z
    .array(z.object({ id: z.string(), username: z.string(), name: z.string().optional() }))
    .optional(),
  meta: z.object({ next_token: z.string().optional() }).optional(),
});

/** Fields asked for on every post. */
export const X_POST_FIELDS =
  'created_at,author_id,conversation_id,in_reply_to_user_id,public_metrics';

const metricsSchema = z
  .object({
    retweet_count: z.number().optional(),
    reply_count: z.number().optional(),
    like_count: z.number().optional(),
    quote_count: z.number().optional(),
    bookmark_count: z.number().optional(),
    impression_count: z.number().optional(),
  })
  .optional();

const postSchema = z.object({
  id: z.string().regex(/^\d{1,20}$/),
  text: z.string(),
  author_id: z.string().optional(),
  created_at: z.string().optional(),
  conversation_id: z.string().optional(),
  in_reply_to_user_id: z.string().optional(),
  public_metrics: metricsSchema,
});

const userSchema = z.object({
  id: z.string(),
  username: z.string(),
  public_metrics: z.object({ following_count: z.number().optional() }).optional(),
});

const problemSchema = z.object({
  resource_id: z.string().optional(),
  value: z.string().optional(),
  type: z.string().optional(),
  title: z.string().optional(),
});

const pageSchema = z.object({
  data: z.array(postSchema).optional(),
  includes: z.object({ users: z.array(userSchema).optional() }).optional(),
  meta: z
    .object({ newest_id: z.string().optional(), result_count: z.number().optional() })
    .optional(),
  errors: z.array(problemSchema).optional(),
});

const userAnswerSchema = z.object({
  data: userSchema.optional(),
  errors: z.array(problemSchema).optional(),
});

const n = (v: number | undefined): number => (v === undefined ? 0 : Math.max(0, Math.trunc(v)));

/** Turn X's public_metrics into {@link PostMetrics}. */
function toMetrics(m: z.infer<typeof metricsSchema>): PostMetrics | null {
  if (!m) return null;
  return {
    impressions: m.impression_count === undefined ? null : n(m.impression_count),
    likes: n(m.like_count),
    reposts: n(m.retweet_count),
    replies: n(m.reply_count),
    quotes: n(m.quote_count),
    bookmarks: m.bookmark_count === undefined ? null : n(m.bookmark_count),
  };
}

/** A problem that means "this post is not there for you" (deleted, protected, suspended). */
const isGone = (p: z.infer<typeof problemSchema>): boolean =>
  /resource-not-found|not-authorized-for-resource/.test(p.type ?? '') ||
  /not found|authorization/i.test(p.title ?? '');

/** A page from a parsed answer (exported for tests). */
export function pageOf(raw: unknown): Result<{ page: XPage; users: number }, XError> {
  const parsed = pageSchema.safeParse(raw);
  if (!parsed.success) return err({ code: 'invalid', message: 'unexpected answer from X' });
  const handles = new Map((parsed.data.includes?.users ?? []).map((u) => [u.id, u.username]));
  const posts = (parsed.data.data ?? []).map((p): XPost => ({
    id: p.id,
    authorId: p.author_id ?? '',
    authorHandle: p.author_id !== undefined ? (handles.get(p.author_id) ?? null) : null,
    text: p.text,
    createdAt: p.created_at ?? null,
    conversationId: p.conversation_id ?? null,
    inReplyToUserId: p.in_reply_to_user_id ?? null,
    metrics: toMetrics(p.public_metrics),
  }));
  const missing = (parsed.data.errors ?? []).filter(isGone).flatMap((e) => {
    const id = e.resource_id ?? e.value;
    return id !== undefined && /^\d{1,20}$/.test(id) ? [id] : [];
  });
  const newest = parsed.data.meta?.newest_id;
  return ok({
    page: { posts, missing, ...(newest !== undefined ? { newestId: newest } : {}) },
    users: handles.size,
  });
}

/** Options of {@link createXHttpClient}. */
export type XHttpClientOptions = {
  /** The app's bearer token (from the environment; never logged or stored). */
  bearerToken: string;
  /** Default `https://api.x.com/2`. */
  baseUrl?: string;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** The clock's milliseconds (latency only). */
  nowMs: () => number;
};

/**
 * The X API over HTTPS with the app's bearer token: GET requests only. The
 * token goes in the Authorization header and nowhere else (not in errors, not
 * in logs).
 */
export function createXHttpClient(o: XHttpClientOptions): XClient {
  const base = (o.baseUrl ?? 'https://api.x.com/2').replace(/\/$/, '');
  const doFetch = o.fetch ?? fetch;
  const nowMs = o.nowMs;

  const get = async (
    endpoint: string,
    path: string,
    query: Record<string, string | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<{ call: XCall; body: Result<unknown, XError> }> => {
    const url = new URL(`${base}/${path}`);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    const started = nowMs();
    const timeout = AbortSignal.timeout(o.timeoutMs ?? 15_000);
    const call: XCall = { endpoint, status: null, latencyMs: 0, posts: 0, users: 0 };
    try {
      const res = await doFetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${o.bearerToken}`, accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      call.status = res.status;
      call.latencyMs = nowMs() - started;
      const fail = (code: XError['code'], message: string) => ({
        call,
        body: err({ code, message }) as Result<unknown, XError>,
      });
      if (res.status === 401) return fail('unauthorized', 'X refused the token');
      if (res.status === 403) return fail('forbidden', 'X does not allow this read');
      if (res.status === 404) return fail('not_found', 'not found on X');
      if (res.status === 429) return fail('rate_limited', 'X asks to wait (rate limit)');
      // Pay-per-use apps read only with credits bought in the developer console.
      if (res.status === 402)
        return fail('payment_required', 'no X credits left (buy credits in the developer console)');
      if (res.status >= 500) return fail('server_error', `X answered ${String(res.status)}`);
      if (!res.ok) return fail('failed', `X answered ${String(res.status)}`);
      return { call, body: ok(await res.json()) };
    } catch {
      call.latencyMs = nowMs() - started;
      return { call, body: err({ code: 'unreachable', message: 'X could not be reached' }) };
    }
  };

  const page = async (
    endpoint: string,
    path: string,
    query: Record<string, string | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<XAnswer<XPage>> => {
    const { call, body } = await get(
      endpoint,
      path,
      {
        ...query,
        'tweet.fields': X_POST_FIELDS,
        expansions: 'author_id',
        'user.fields': 'username',
      },
      signal,
    );
    if (!body.ok) return { call, result: body };
    const p = pageOf(body.value);
    if (!p.ok) return { call, result: p };
    call.posts = p.value.page.posts.length;
    call.users = p.value.users;
    return { call, result: ok(p.value.page) };
  };

  const clampMax = (max: number, min: number): string =>
    String(Math.min(100, Math.max(min, Math.trunc(max))));

  return {
    async userByHandle(handle, signal) {
      const { call, body } = await get(
        'users/by/username/:username',
        `users/by/username/${encodeURIComponent(handle)}`,
        { 'user.fields': 'public_metrics' },
        signal,
      );
      if (!body.ok) return { call, result: body };
      const u = userAnswerSchema.safeParse(body.value);
      if (!u.success)
        return { call, result: err({ code: 'invalid', message: 'unexpected answer from X' }) };
      if (!u.data.data)
        return { call, result: err({ code: 'not_found', message: 'no such user on X' }) };
      call.users = 1;
      const following = u.data.data.public_metrics?.following_count;
      return {
        call,
        result: ok({
          id: u.data.data.id,
          username: u.data.data.username,
          ...(following !== undefined ? { followingCount: following } : {}),
        }),
      };
    },
    mentions(userId, q, signal) {
      return page(
        'users/:id/mentions',
        `users/${encodeURIComponent(userId)}/mentions`,
        { max_results: clampMax(q.max, 5), since_id: q.sinceId },
        signal,
      );
    },
    userPosts(userId, q, signal) {
      return page(
        'users/:id/tweets',
        `users/${encodeURIComponent(userId)}/tweets`,
        { max_results: clampMax(q.max, 5), since_id: q.sinceId },
        signal,
      );
    },
    search(query, q, signal) {
      return page(
        'tweets/search/recent',
        'tweets/search/recent',
        { query, max_results: clampMax(q.max, 10), since_id: q.sinceId },
        signal,
      );
    },
    async posts(ids, signal) {
      const list = [...new Set(ids)].filter((i) => /^\d{1,20}$/.test(i)).slice(0, 100);
      if (list.length === 0)
        return {
          call: { endpoint: 'tweets', status: null, latencyMs: 0, posts: 0, users: 0 },
          result: ok({ posts: [], missing: [] }),
        };
      return page('tweets', 'tweets', { ids: list.join(',') }, signal);
    },
    async following(userId, q, signal) {
      const { call, body } = await get(
        'users/:id/following',
        `users/${encodeURIComponent(userId)}/following`,
        {
          max_results: String(Math.min(1000, Math.max(1, Math.trunc(q.max)))),
          pagination_token: q.paginationToken,
          'user.fields': 'username,name',
        },
        signal,
      );
      if (!body.ok) return { call, result: body };
      const a = followingAnswerSchema.safeParse(body.value);
      if (!a.success)
        return { call, result: err({ code: 'invalid', message: 'unexpected answer from X' }) };
      const users = (a.data.data ?? []).map((u) => ({
        id: u.id,
        username: u.username,
        name: u.name ?? null,
      }));
      call.users = users.length;
      const next = a.data.meta?.next_token;
      return { call, result: ok({ users, ...(next !== undefined ? { next } : {}) }) };
    },
  };
}

/** The post id of an X status URL (`https://x.com/<user>/status/<id>`) or a bare id. */
export function xPostIdOf(urlOrId: string): string | undefined {
  const t = urlOrId.trim();
  if (/^\d{1,20}$/.test(t)) return t;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return undefined;
  }
  const host = u.hostname.replace(/^(www\.|mobile\.)/, '');
  if (u.protocol !== 'https:' || (host !== 'x.com' && host !== 'twitter.com')) return undefined;
  const m = /^\/(?:[A-Za-z0-9_]{1,15}|i(?:\/web)?)\/status(?:es)?\/(\d{1,20})(?:\/|$)/.exec(
    u.pathname,
  );
  return m?.[1];
}
