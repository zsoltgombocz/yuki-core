import {
  err,
  ok,
  type AppError,
  type Clock,
  type Config,
  type Logger,
  type Result,
} from '@yuki/kernel';
import {
  PUBLIC,
  createTaint,
  type ApiCallRepository,
  type ContentRepository,
  type Percept,
  type XPostKind,
  type XStore,
  type XFollowing,
  readXFollowing,
  writeXFollowing,
} from '@yuki/memory';
import { xPostIdOf, type XAnswer, type XClient, type XPost } from './client.js';

/** The `x` section of the config. */
export type XConfig = Config['x'];

/** The service name X reads are recorded under (`api_calls.service`, the budget's "by role"). */
export const X_SERVICE = 'x';

/** A mention is offered to her for a reply this long after it was posted. */
const REPLY_WINDOW_MS = 2 * 86_400_000;
/** Most mentions one stimulus names. */
const PENDING_MAX = 10;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** What one poll did. */
export type XPollOutcome = {
  status: 'ok' | 'quiet' | 'capped' | 'budget' | 'missing' | 'failed';
  read: number;
  added: number;
  optedOut: number;
  code?: string;
};

/** The X sense's health, for the fronts page. */
export type XHealth = {
  connected: boolean;
  lastPollAt?: string;
  backlog: number;
  detail?: string;
};

/** The month's X spending against the cap. */
export type XSpend = { monthUsd: number; capUsd: number; capped: boolean };

/** Dependencies of {@link createXService}. */
export type XServiceDeps = {
  /** Absent: no token, the ability is missing. */
  client: XClient | undefined;
  store: XStore;
  apiCalls: ApiCallRepository;
  content: ContentRepository;
  /** The episode node a percept was recorded as. */
  episodeOf: (perceptId: string) => string | undefined;
  /** The percept id an episode node was recorded from (`x:<post id>` for X). */
  perceptOf: (nodeId: string) => string | undefined;
  /** Remove an episode from her mind (the post was deleted, its author opted out). */
  purgeEpisode: (nodeId: string) => void;
  config: XConfig;
  clock: Clock;
  logger: Logger;
  /** In quiet hours nothing is read. */
  quiet: () => boolean;
  /** The daily budget guard stopped background spending. */
  budgetStopped: () => boolean;
  /** Start of the local day (ISO), for the replies-per-day count. */
  dayStart: () => string;
  /** The month's cap was reached (once a month). */
  onCapReached?: (spend: XSpend) => void;
};

/**
 * Reading X for her: the sense's polls (mentions, replies to her posts), the
 * tools' reads, deleted-post removal, reply drafts from mentions and the
 * numbers of her published posts. Every request is costed (`api_calls`),
 * counts toward the daily budget, and stops at the month's cap. Read-only:
 * there is no way to post from here.
 */
export interface XService {
  /** Whether a token is set. */
  configured(): boolean;
  /** Her handle. */
  handle(): string;
  /** The lane of X percepts (`x:<handle>`, public). */
  lane(): string;
  /** One round: poll, then the numbers and the deleted-post check when due. Never in quiet hours. */
  tick(emit: (p: Percept) => void, signal?: AbortSignal): Promise<XPollOutcome>;
  /** Poll mentions and replies once, emitting a percept per new post. */
  poll(emit: (p: Percept) => void, signal?: AbortSignal): Promise<XPollOutcome>;
  /** Episode ids of mentions she has not decided on (recent ones only). */
  pendingEpisodes(): string[];
  /** A content item of kind `reply` from a mention's episode (the owner approves and posts it). */
  replyFromEpisode(
    episodeId: string,
    runId?: string,
  ): Result<{ contentId: string; existing: boolean }, AppError>;
  /** Read the public numbers of published items with an X URL. Returns how many were read. */
  refreshMetrics(signal?: AbortSignal): Promise<number>;
  /** Check that read-in posts still exist; deleted ones are removed. Returns how many were gone. */
  recheck(signal?: AbortSignal): Promise<number>;
  /** Drop what the opt-out list covers (free: no request). Returns how many. */
  applyOptOut(): number;
  /** A post that is gone on X: its text and episode are removed, its open reply draft fails. */
  forget(postId: string): void;
  /** Search recent posts (tool). Opted-out authors are left out. */
  search(
    query: string,
    max: number,
    runId?: string,
    signal?: AbortSignal,
  ): Promise<Result<XPost[], AppError>>;
  /** Read one post (tool). */
  read(postId: string, runId?: string, signal?: AbortSignal): Promise<Result<XPost, AppError>>;
  /** Her own recent posts with their numbers (tool). */
  myPosts(max: number, runId?: string, signal?: AbortSignal): Promise<Result<XPost[], AppError>>;
  /**
   * Who her own account follows (tool). Once a local day one user read checks her following
   * count; the list is read again only when the count differs from the stored list (or there is
   * none). Otherwise the stored copy (`fresh: false`).
   */
  following(
    runId?: string,
    signal?: AbortSignal,
  ): Promise<
    Result<XFollowing & { fresh: boolean; truncated: boolean; changed: boolean }, AppError>
  >;
  /** The month's spending. */
  spend(): XSpend;
  health(): XHealth;
}

const byId = (a: XPost, b: XPost): number => {
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
};

/** Create the {@link XService}. */
export function createXService(deps: XServiceDeps): XService {
  const cfg = deps.config;
  const handle = cfg.handle ?? '';
  const lane = `x:${handle.toLowerCase()}`;
  const optIds = new Set(cfg.opt_out.filter((o) => /^\d+$/.test(o)));
  // An all-digit entry may be a user id or a handle (X handles can be all digits): both match.
  const optHandles = new Set(cfg.opt_out.map((o) => o.replace(/^@/, '').toLowerCase()));
  const optedOut = (authorId: string, authorHandle: string | null): boolean =>
    optIds.has(authorId) || (authorHandle !== null && optHandles.has(authorHandle.toLowerCase()));
  let lastPollAt: string | undefined;
  let lastCode: string | undefined;
  let cappedMonth: string | undefined;

  const monthStartMs = (): number => {
    const d = deps.clock.now();
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  };
  const spend = (): XSpend => {
    const monthUsd = deps.apiCalls.spentSince(X_SERVICE, monthStartMs());
    return { monthUsd, capUsd: cfg.monthly_usd_cap, capped: monthUsd >= cfg.monthly_usd_cap };
  };

  /** Whether a request may go out now: the month's cap, then the daily budget. */
  const gate = (): Result<XClient, AppError> => {
    if (!deps.client) return err({ code: 'not_available', message: 'X is not set up' });
    const s = spend();
    if (s.capped) {
      const month = new Date(monthStartMs()).toISOString().slice(0, 7);
      if (cappedMonth !== month) {
        cappedMonth = month;
        deps.logger.warn(
          { month_usd: Number(s.monthUsd.toFixed(4)), cap_usd: s.capUsd },
          'X monthly cap reached: reading stops until next month',
        );
        deps.onCapReached?.(s);
      }
      return err({ code: 'x_cap_reached', message: "this month's X reading budget is used up" });
    }
    if (deps.budgetStopped())
      return err({ code: 'budget_exceeded', message: "today's budget does not allow X reads" });
    return ok(deps.client);
  };

  /** Make one request through the gate and record its estimated cost. */
  const request = async <T>(
    fn: (c: XClient) => Promise<XAnswer<T>>,
    runId?: string,
  ): Promise<Result<T, AppError>> => {
    const g = gate();
    if (!g.ok) return g;
    const a = await fn(g.value);
    const cost =
      a.call.posts * cfg.unit_prices.post_read_usd + a.call.users * cfg.unit_prices.user_read_usd;
    deps.apiCalls.record({
      ...(runId !== undefined ? { runId } : {}),
      service: X_SERVICE,
      endpoint: a.call.endpoint,
      items: a.call.posts + a.call.users,
      costUsd: cost,
      ok: a.result.ok,
      ...(a.call.status !== null ? { status: a.call.status } : {}),
      latencyMs: a.call.latencyMs,
    });
    if (!a.result.ok)
      deps.logger.warn({ endpoint: a.call.endpoint, code: a.result.error.code }, 'X read failed');
    return a.result;
  };

  /** Her user id: looked up once (a user read costs), then kept. */
  const ownId = async (signal?: AbortSignal): Promise<Result<string, AppError>> => {
    const key = `user:${handle.toLowerCase()}`;
    const known = deps.store.cursor(key);
    if (known !== undefined) return ok(known);
    const u = await request((c) => c.userByHandle(handle, signal));
    if (!u.ok) return u;
    deps.store.setCursor(key, u.value.id);
    return ok(u.value.id);
  };

  /** The open reply draft of a post fails when the post is gone (only moves she may make). */
  const failDraft = (contentId: string | null, why: string): void => {
    if (contentId === null) return;
    const item = deps.content.get(contentId, PUBLIC);
    if (!item || !['drafting', 'checking', 'revising'].includes(item.status)) return;
    const r = deps.content.move(
      contentId,
      'failed',
      { actor: 'system', reason: why },
      PUBLIC,
      createTaint(PUBLIC),
      { failure: why },
    );
    if (!r.ok)
      deps.logger.warn({ code: r.error.code, content: contentId }, 'reply draft not failed');
  };

  const removeEpisode = (postId: string): void => {
    const ep = deps.episodeOf(`x:${postId}`);
    if (ep !== undefined) deps.purgeEpisode(ep);
  };

  const forget = (postId: string): void => {
    const p = deps.store.get(postId);
    deps.store.markGone(postId);
    removeEpisode(postId);
    failDraft(p?.contentId ?? null, 'the post it answers was deleted on X');
    deps.logger.info({ post: postId }, 'X post gone: removed');
  };

  const ingest = (
    posts: readonly XPost[],
    kind: XPostKind,
    selfId: string,
    emit: (p: Percept) => void,
    out: XPollOutcome,
  ): void => {
    for (const p of [...posts].sort(byId)) {
      out.read++;
      if (p.authorId === selfId || deps.store.get(p.id)) continue;
      const base = {
        postId: p.id,
        kind,
        authorId: p.authorId,
        authorHandle: p.authorHandle,
        conversationId: p.conversationId,
        createdAt: p.createdAt,
      };
      if (optedOut(p.authorId, p.authorHandle)) {
        // Only the id stays, so the post is never read in again.
        deps.store.add({ ...base, text: null, status: 'opted_out' });
        out.optedOut++;
        continue;
      }
      if (!deps.store.add({ ...base, text: p.text, status: 'new' })) continue;
      out.added++;
      const who = p.authorHandle !== null ? `@${p.authorHandle}` : 'someone';
      // Public data from X: no person, no identity, so no owner authority whatever it says.
      emit({
        id: `x:${p.id}`,
        source: 'x',
        lane,
        personId: null,
        identity: 'none',
        modality: 'text',
        latencyClass: 'background',
        final: true,
        text: `${who} ${kind === 'reply' ? 'replied to you' : 'mentioned you'} on X: ${p.text}`,
        refs: [{ type: 'url', id: `https://x.com/i/status/${p.id}` }],
        audience: PUBLIC,
        at: p.createdAt ?? deps.clock.now().toISOString(),
      });
    }
  };

  const filtered = (posts: readonly XPost[]): XPost[] =>
    posts.filter((p) => !optedOut(p.authorId, p.authorHandle));

  const due = (cursor: string, everyMs: number): boolean => {
    const at = deps.store.cursor(cursor);
    return at === undefined || deps.clock.nowMs() - Date.parse(at) >= everyMs;
  };

  const service: XService = {
    configured: () => deps.client !== undefined,
    handle: () => handle,
    lane: () => lane,
    async poll(emit, signal) {
      const out: XPollOutcome = { status: 'ok', read: 0, added: 0, optedOut: 0 };
      if (!deps.client) return { ...out, status: 'missing' };
      if (deps.quiet()) return { ...out, status: 'quiet' };
      service.applyOptOut();
      const fail = (e: AppError): XPollOutcome => {
        lastCode = e.code;
        return {
          ...out,
          status:
            e.code === 'x_cap_reached'
              ? 'capped'
              : e.code === 'budget_exceeded'
                ? 'budget'
                : 'failed',
          code: e.code,
        };
      };
      const me = await ownId(signal);
      if (!me.ok) return fail(me.error);
      const since = deps.store.cursor('mentions');
      const m = await request((c) =>
        c.mentions(
          me.value,
          { ...(since !== undefined ? { sinceId: since } : {}), max: cfg.max_per_poll },
          signal,
        ),
      );
      if (!m.ok) return fail(m.error);
      ingest(m.value.posts, 'mention', me.value, emit, out);
      if (m.value.newestId !== undefined) deps.store.setCursor('mentions', m.value.newestId);
      if (cfg.read_replies) {
        const rs = deps.store.cursor('replies');
        const r = await request((c) =>
          c.search(
            `to:${handle} -from:${handle}`,
            { ...(rs !== undefined ? { sinceId: rs } : {}), max: cfg.max_per_poll },
            signal,
          ),
        );
        if (!r.ok) return fail(r.error);
        ingest(r.value.posts, 'reply', me.value, emit, out);
        if (r.value.newestId !== undefined) deps.store.setCursor('replies', r.value.newestId);
      }
      // Retention reaches her mind too: the episode holding a post's text goes with the text.
      for (const id of deps.store.pruneText(
        new Date(deps.clock.nowMs() - cfg.retention_days * DAY).toISOString(),
      ))
        removeEpisode(id);
      lastPollAt = deps.clock.now().toISOString();
      lastCode = undefined;
      deps.logger.info({ read: out.read, added: out.added, opted_out: out.optedOut }, 'X polled');
      return out;
    },
    async tick(emit, signal) {
      const r = await service.poll(emit, signal);
      if (r.status !== 'ok') return r;
      if (due('metrics_at', cfg.metrics_hours * HOUR)) {
        await service.refreshMetrics(signal);
        deps.store.setCursor('metrics_at', deps.clock.now().toISOString());
      }
      if (due('recheck_at', cfg.recheck_hours * HOUR)) {
        await service.recheck(signal);
        deps.store.setCursor('recheck_at', deps.clock.now().toISOString());
      }
      return r;
    },
    pendingEpisodes() {
      const nowMs = deps.clock.nowMs();
      const since = new Date(nowMs - REPLY_WINDOW_MS).toISOString();
      return deps.store
        .pending(since, 50)
        .filter((p) => p.createdAt === null || Date.parse(p.createdAt) >= nowMs - REPLY_WINDOW_MS)
        .flatMap((p) => {
          const ep = deps.episodeOf(`x:${p.postId}`);
          return ep !== undefined ? [ep] : [];
        })
        .slice(-PENDING_MAX);
    },
    replyFromEpisode(episodeId, runId) {
      const percept = deps.perceptOf(episodeId);
      const postId = percept?.startsWith('x:') === true ? percept.slice(2) : undefined;
      if (postId === undefined) return err({ code: 'wrong_type', message: 'not a post from X' });
      const post = deps.store.get(postId);
      if (
        post?.text === undefined ||
        post.text === null ||
        post.status === 'gone' ||
        post.status === 'opted_out'
      )
        return err({ code: 'not_available', message: 'that post cannot be answered' });
      if (optedOut(post.authorId, post.authorHandle))
        return err({ code: 'not_available', message: 'that post cannot be answered' });
      if (post.contentId !== null) return ok({ contentId: post.contentId, existing: true });
      const dayStart = deps.dayStart();
      const today = deps.content
        .list(PUBLIC, { kinds: ['reply'], limit: 500 })
        .filter((i) => i.source.type === 'x_mention' && i.createdAt >= dayStart).length;
      if (today >= cfg.replies_per_day)
        return err({ code: 'too_many', message: 'enough reply drafts for today' });
      const who = post.authorHandle !== null ? `@${post.authorHandle}` : 'someone';
      const r = deps.content.create(
        {
          kind: 'reply',
          platforms: ['x'],
          title: `Reply to ${who} on X`,
          pitch: `A reply to ${who}'s post that ${post.kind === 'reply' ? 'answers' : 'mentions'} you on X (the post is linked).`,
          status: 'drafting',
          origin: 'own_thought',
          source: { type: 'x_mention', ref: episodeId },
          from: [episodeId],
          targetUrl: `https://x.com/${post.authorHandle ?? 'i'}/status/${post.postId}`,
          ...(runId !== undefined ? { runId } : {}),
          actor: 'yuki',
        },
        createTaint(PUBLIC),
      );
      if (!r.ok) return r;
      deps.store.markHandled(postId, r.value.id);
      return ok({ contentId: r.value.id, existing: false });
    },
    async refreshMetrics(signal) {
      if (!deps.client) return 0;
      const nowMs = deps.clock.nowMs();
      const wanted = new Map<string, string>();
      for (const item of deps.content.listAll(['published'])) {
        for (const pub of deps.content.publications(item.id, item.visibility)) {
          if (pub.platform !== 'x') continue;
          if (nowMs - Date.parse(pub.at) > cfg.metrics_days * DAY) continue;
          const id = xPostIdOf(pub.url);
          if (id === undefined) continue;
          const last = deps.store.metricsOf(item.id).find((m) => m.postId === id);
          if (last && nowMs - Date.parse(last.fetchedAt) < cfg.metrics_hours * HOUR - 60_000)
            continue;
          wanted.set(id, item.id);
        }
      }
      const ids = [...wanted.keys()];
      let read = 0;
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const r = await request((c) => c.posts(chunk, signal));
        if (!r.ok) break;
        for (const p of r.value.posts) {
          const nodeId = wanted.get(p.id);
          if (nodeId === undefined) continue;
          deps.store.putMetrics({
            nodeId,
            platform: 'x',
            postId: p.id,
            status: 'ok',
            metrics: p.metrics,
          });
          read++;
        }
        for (const id of r.value.missing) {
          const nodeId = wanted.get(id);
          if (nodeId !== undefined)
            deps.store.putMetrics({
              nodeId,
              platform: 'x',
              postId: id,
              status: 'gone',
              metrics: null,
            });
        }
      }
      return read;
    },
    async recheck(signal) {
      if (!deps.client) return 0;
      const nowMs = deps.clock.nowMs();
      const list = deps.store.toRecheck(
        new Date(nowMs - cfg.retention_days * DAY).toISOString(),
        new Date(nowMs - cfg.recheck_hours * HOUR + 60_000).toISOString(),
        100,
      );
      if (list.length === 0) return 0;
      const r = await request((c) =>
        c.posts(
          list.map((p) => p.postId),
          signal,
        ),
      );
      if (!r.ok) return 0;
      for (const id of r.value.missing) forget(id);
      deps.store.markChecked(r.value.posts.map((p) => p.id));
      return r.value.missing.length;
    },
    applyOptOut() {
      if (optIds.size === 0 && optHandles.size === 0) return 0;
      let n = 0;
      // Also posts whose text retention already dropped: their episode may still be there.
      for (const p of deps.store.live(5000)) {
        if (!optedOut(p.authorId, p.authorHandle)) continue;
        deps.store.markOptedOut(p.postId);
        removeEpisode(p.postId);
        failDraft(p.contentId, 'its author asked not to be answered');
        n++;
      }
      return n;
    },
    forget,
    async search(query, max, runId, signal) {
      const r = await request((c) => c.search(query, { max }, signal), runId);
      return r.ok ? ok(filtered(r.value.posts)) : r;
    },
    async read(postId, runId, signal) {
      const r = await request((c) => c.posts([postId], signal), runId);
      if (!r.ok) return r;
      if (r.value.missing.includes(postId) || r.value.posts.length === 0) {
        if (deps.store.get(postId)) forget(postId);
        return err({
          code: 'not_found',
          message: 'that post is not there (deleted or not public)',
        });
      }
      const p = filtered(r.value.posts)[0];
      if (!p) return err({ code: 'not_available', message: 'that author asked not to be read' });
      return ok(p);
    },
    async myPosts(max, runId, signal) {
      const me = await ownId(signal);
      if (!me.ok) return me;
      const r = await request((c) => c.userPosts(me.value, { max }, signal), runId);
      return r.ok ? ok(r.value.posts) : r;
    },
    async following(runId, signal) {
      // Cheap by design: once a local day one user read (her own account, ~1 cent) gives how
      // many accounts she follows; the list (one user read per account) is read again only
      // when that number differs from the stored list, or there is no list yet.
      const kept = readXFollowing(deps.store);
      const checked = kept?.checkedAt ?? kept?.readAt;
      if (kept !== undefined && checked !== undefined && checked >= deps.dayStart())
        return ok({ ...kept, fresh: false, truncated: false, changed: false });
      const me = await request((c) => c.userByHandle(handle, signal), runId);
      if (!me.ok) return me;
      deps.store.setCursor(`user:${handle.toLowerCase()}`, me.value.id);
      const now = deps.clock.now().toISOString();
      const count = me.value.followingCount;
      if (
        kept !== undefined &&
        count !== undefined &&
        Math.min(count, cfg.following_max) === kept.accounts.length
      ) {
        const same: XFollowing = { ...kept, checkedAt: now };
        writeXFollowing(deps.store, same);
        return ok({ ...same, fresh: false, truncated: false, changed: false });
      }
      const accounts: XFollowing['accounts'] = [];
      let token: string | undefined;
      let truncated = false;
      for (;;) {
        const left = cfg.following_max - accounts.length;
        const r = await request(
          (c) =>
            c.following(
              me.value.id,
              { max: left, ...(token !== undefined ? { paginationToken: token } : {}) },
              signal,
            ),
          runId,
        );
        if (!r.ok) return r;
        for (const u of r.value.users)
          accounts.push({ id: u.id, handle: u.username, name: u.name });
        token = r.value.next;
        if (token === undefined) break;
        if (accounts.length >= cfg.following_max) {
          truncated = true;
          break;
        }
      }
      const list: XFollowing = { readAt: now, checkedAt: now, accounts };
      writeXFollowing(deps.store, list);
      return ok({ ...list, fresh: true, truncated, changed: true });
    },
    spend,
    health() {
      const s = spend();
      const backlog = deps.store.pending(
        new Date(deps.clock.nowMs() - REPLY_WINDOW_MS).toISOString(),
        1000,
      ).length;
      const detail = !deps.client
        ? 'no token'
        : s.capped
          ? 'monthly cap reached'
          : deps.quiet()
            ? 'quiet hours'
            : lastCode !== undefined
              ? `last poll failed: ${lastCode}`
              : undefined;
      return {
        connected: deps.client !== undefined && !s.capped && lastCode === undefined,
        ...(lastPollAt !== undefined ? { lastPollAt } : {}),
        backlog,
        ...(detail !== undefined ? { detail } : {}),
      };
    },
  };
  return service;
}
