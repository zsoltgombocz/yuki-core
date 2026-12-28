import { z } from 'zod';
import { err, ok, type AppError, type Clock, type Result } from '@yuki/kernel';

/** Why a Last.fm call failed (codes only: the server's words never reach the model). */
export type LastfmError = AppError<
  'not_configured' | 'rate_limited' | 'not_found' | 'unavailable' | 'bad_response' | 'invalid_key'
>;

/** One scrobble (or the track playing now) of a user. */
export type RecentTrack = {
  artist: string;
  track: string;
  album?: string;
  url?: string;
  /** Playing right now (Last.fm marks it; it has no time). */
  nowPlaying: boolean;
  /** When it was scrobbled (epoch ms); absent for the track playing now. */
  atMs?: number;
};

/** What Last.fm says about one track. Public catalogue data (untrusted text). */
export type TrackInfo = {
  artist: string;
  track: string;
  album?: string;
  url?: string;
  durationSec?: number;
  listeners?: number;
  tags: string[];
  /** The wiki summary, tags stripped (absent when there is none). */
  summary?: string;
  /** How often the given user played it (only when a user was asked for). */
  userPlaycount?: number;
};

/** What Last.fm says about one artist. Public catalogue data (untrusted text). */
export type ArtistInfo = {
  artist: string;
  url?: string;
  listeners?: number;
  tags: string[];
  similar: string[];
  /** The biography summary, tags stripped. */
  summary?: string;
};

/** One recorded call (no user name, no key, no answer). */
export type LastfmCall = {
  method: string;
  ok: boolean;
  code?: string;
  durationMs: number;
  runId?: string;
};

/** The Last.fm client the music sense and tools use. */
export interface LastfmClient {
  /** A user's latest scrobbles, the track playing now first (when there is one). */
  recentTracks(
    q: { user: string; limit: number; fromMs?: number; runId?: string },
    signal?: AbortSignal,
  ): Promise<Result<RecentTrack[], LastfmError>>;
  /** A track's info, tags and wiki summary; with `user`, how often they played it. */
  trackInfo(
    q: { artist: string; track: string; user?: string; runId?: string },
    signal?: AbortSignal,
  ): Promise<Result<TrackInfo, LastfmError>>;
  /** An artist's info, tags, similar artists and biography summary. */
  artistInfo(
    q: { artist: string; runId?: string },
    signal?: AbortSignal,
  ): Promise<Result<ArtistInfo, LastfmError>>;
}

/** Dependencies of {@link createLastfmClient}. */
export type LastfmClientDeps = {
  apiKey: string;
  clock: Clock;
  /** The HTTP client (default: the global `fetch`). */
  fetch?: typeof fetch;
  /** Every call, counted (free of charge, but recorded like any tool call). */
  record?: (c: LastfmCall) => void;
  /**
   * Calls allowed in any 60 seconds (default 20). Last.fm asks clients not to
   * make many calls in a short time and answers error 29 when they do; this
   * keeps well below that.
   */
  maxPerMinute?: number;
  /** Default `https://ws.audioscrobbler.com/2.0/`. */
  baseUrl?: string;
};

const MINUTE_MS = 60_000;
/** After Last.fm says "too many requests", nothing is asked for this long. */
export const LASTFM_BACKOFF_MS = 5 * MINUTE_MS;
const LOOKUP_TTL_MS = 6 * 3_600_000;
const RECENT_TTL_MS = MINUTE_MS;
const CACHE_MAX = 300;
const TIMEOUT_MS = 10_000;

const num = z.union([z.string(), z.number()]).transform((v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
});
/** Last.fm's JSON turns a list of one into an object: read both as a list. */
const listOf = <T extends z.ZodType>(item: T) =>
  z
    .union([z.array(item), item])
    .optional()
    .transform((v): z.infer<T>[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]));
const text = z.object({ '#text': z.string().optional() }).loose();
const tagList = z
  .union([z.object({ tag: listOf(z.object({ name: z.string() }).loose()) }).loose(), z.string()])
  .optional()
  .transform((v) => (typeof v === 'object' ? v.tag.map((t) => t.name) : []));

const recentSchema = z.object({
  recenttracks: z
    .object({
      track: listOf(
        z
          .object({
            name: z.string(),
            artist: z.union([text, z.object({ name: z.string() }).loose()]),
            album: text.optional(),
            url: z.string().optional(),
            '@attr': z.object({ nowplaying: z.string().optional() }).loose().optional(),
            date: z.object({ uts: num }).loose().optional(),
          })
          .loose(),
      ),
    })
    .loose(),
});

const trackSchema = z.object({
  track: z
    .object({
      name: z.string(),
      url: z.string().optional(),
      duration: num.optional(),
      listeners: num.optional(),
      userplaycount: num.optional(),
      artist: z.union([z.object({ name: z.string() }).loose(), z.string()]),
      album: z.object({ title: z.string().optional() }).loose().optional(),
      toptags: tagList,
      wiki: z.object({ summary: z.string().optional() }).loose().optional(),
    })
    .loose(),
});

const artistSchema = z.object({
  artist: z
    .object({
      name: z.string(),
      url: z.string().optional(),
      stats: z.object({ listeners: num.optional() }).loose().optional(),
      similar: z
        .object({ artist: listOf(z.object({ name: z.string() }).loose()) })
        .loose()
        .optional(),
      tags: tagList,
      bio: z.object({ summary: z.string().optional() }).loose().optional(),
    })
    .loose(),
});

const errorSchema = z.object({ error: num, message: z.string().optional() }).loose();

/** Strip HTML tags and Last.fm's "Read more" link from a summary; at most `max` characters. */
export function plainSummary(html: string | undefined, max = 600): string | undefined {
  if (html === undefined) return undefined;
  const s = html
    .replace(/<a [^>]*>\s*Read more on Last\.fm\s*<\/a>\.?/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (s === '') return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const clip = (s: string, n: number) => s.trim().slice(0, n);

/** The error code of a Last.fm error number (https://www.last.fm/api/errorcodes). */
function codeOf(n: number | undefined): LastfmError['code'] {
  switch (n) {
    case 6:
    case 7:
      return 'not_found';
    case 10:
    case 26:
      return 'invalid_key';
    case 29:
      return 'rate_limited';
    default:
      return 'unavailable';
  }
}

/**
 * Create the {@link LastfmClient}: plain `fetch`, an API key only (these
 * methods read public data and need no login), JSON answers checked with zod.
 * It keeps its own pace (at most `maxPerMinute` calls in any minute, and a
 * five-minute pause after Last.fm says it gets too many) and caches lookups
 * for six hours and recent tracks for a minute.
 */
export function createLastfmClient(deps: LastfmClientDeps): LastfmClient {
  const doFetch = deps.fetch ?? fetch;
  const base = deps.baseUrl ?? 'https://ws.audioscrobbler.com/2.0/';
  const maxPerMinute = deps.maxPerMinute ?? 20;
  const calls: number[] = [];
  let pausedUntil = 0;
  const cache = new Map<string, { at: number; value: unknown }>();

  const cached = (key: string, ttl: number): unknown => {
    const c = cache.get(key);
    if (!c) return undefined;
    if (deps.clock.nowMs() - c.at > ttl) {
      cache.delete(key);
      return undefined;
    }
    return c.value;
  };
  const keep = (key: string, value: unknown): void => {
    if (cache.size >= CACHE_MAX) {
      const first = cache.keys().next();
      if (first.done !== true) cache.delete(first.value);
    }
    cache.set(key, { at: deps.clock.nowMs(), value });
  };

  async function call<T>(
    method: string,
    params: Record<string, string>,
    schema: z.ZodType<T>,
    runId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Result<T, LastfmError>> {
    const now = deps.clock.nowMs();
    const fail = (code: LastfmError['code'], durationMs: number, message: string) => {
      deps.record?.({ method, ok: false, code, durationMs, ...(runId ? { runId } : {}) });
      return err({ code, message });
    };
    if (now < pausedUntil) return fail('rate_limited', 0, 'Last.fm asked for a pause');
    while (calls.length > 0 && now - (calls[0] ?? 0) >= MINUTE_MS) calls.shift();
    if (calls.length >= maxPerMinute) return fail('rate_limited', 0, 'too many calls this minute');
    calls.push(now);
    const url = new URL(base);
    url.search = new URLSearchParams({
      method,
      ...params,
      api_key: deps.apiKey,
      format: 'json',
    }).toString();
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await doFetch(url, {
        headers: { 'user-agent': 'yuki-core (music)', accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      return fail('unavailable', deps.clock.nowMs() - now, 'Last.fm did not answer');
    }
    const took = deps.clock.nowMs() - now;
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    const e = errorSchema.safeParse(body);
    if (res.status === 429 || (e.success && e.data.error === 29)) {
      pausedUntil = deps.clock.nowMs() + LASTFM_BACKOFF_MS;
      return fail('rate_limited', took, 'Last.fm asked for a pause');
    }
    if (e.success) return fail(codeOf(e.data.error), took, `Last.fm error ${String(e.data.error)}`);
    if (!res.ok) return fail('unavailable', took, `Last.fm answered ${String(res.status)}`);
    const parsed = schema.safeParse(body);
    if (!parsed.success) return fail('bad_response', took, 'Last.fm answer not understood');
    deps.record?.({ method, ok: true, durationMs: took, ...(runId ? { runId } : {}) });
    return ok(parsed.data);
  }

  return {
    async recentTracks(q, signal) {
      const params: Record<string, string> = {
        user: q.user,
        limit: String(Math.max(1, Math.min(200, q.limit))),
        ...(q.fromMs !== undefined ? { from: String(Math.floor(q.fromMs / 1000)) } : {}),
      };
      const key = `recent|${JSON.stringify(params)}`;
      const hit = cached(key, RECENT_TTL_MS) as RecentTrack[] | undefined;
      if (hit) return ok(hit);
      const r = await call('user.getRecentTracks', params, recentSchema, q.runId, signal);
      if (!r.ok) return r;
      const out: RecentTrack[] = r.value.recenttracks.track.flatMap((t) => {
        const a: { name?: unknown; '#text'?: unknown } = t.artist;
        const artist = clip(
          typeof a.name === 'string' ? a.name : typeof a['#text'] === 'string' ? a['#text'] : '',
          200,
        );
        const track = clip(t.name, 200);
        if (artist === '' || track === '') return [];
        const album = clip(t.album?.['#text'] ?? '', 200);
        const uts = t.date?.uts;
        return [
          {
            artist,
            track,
            ...(album !== '' ? { album } : {}),
            ...(t.url !== undefined ? { url: t.url } : {}),
            nowPlaying: t['@attr']?.nowplaying === 'true',
            ...(uts !== undefined ? { atMs: uts * 1000 } : {}),
          },
        ];
      });
      keep(key, out);
      return ok(out);
    },
    async trackInfo(q, signal) {
      const params: Record<string, string> = {
        artist: q.artist,
        track: q.track,
        autocorrect: '1',
        ...(q.user !== undefined ? { username: q.user } : {}),
      };
      const key = `track|${JSON.stringify(params).toLowerCase()}`;
      const hit = cached(key, LOOKUP_TTL_MS) as TrackInfo | undefined;
      if (hit) return ok(hit);
      const r = await call('track.getInfo', params, trackSchema, q.runId, signal);
      if (!r.ok) return r;
      const t = r.value.track;
      const summary = plainSummary(t.wiki?.summary);
      const album = t.album?.title;
      const info: TrackInfo = {
        artist: clip(typeof t.artist === 'string' ? t.artist : t.artist.name, 200),
        track: clip(t.name, 200),
        ...(album !== undefined && album !== '' ? { album: clip(album, 200) } : {}),
        ...(t.url !== undefined ? { url: t.url } : {}),
        ...(t.duration !== undefined && t.duration > 0
          ? { durationSec: Math.round(t.duration / 1000) }
          : {}),
        ...(t.listeners !== undefined ? { listeners: t.listeners } : {}),
        tags: t.toptags.slice(0, 8).map((x) => clip(x, 40)),
        ...(summary !== undefined ? { summary } : {}),
        ...(q.user !== undefined && t.userplaycount !== undefined
          ? { userPlaycount: t.userplaycount }
          : {}),
      };
      keep(key, info);
      return ok(info);
    },
    async artistInfo(q, signal) {
      const params = { artist: q.artist, autocorrect: '1' };
      const key = `artist|${JSON.stringify(params).toLowerCase()}`;
      const hit = cached(key, LOOKUP_TTL_MS) as ArtistInfo | undefined;
      if (hit) return ok(hit);
      const r = await call('artist.getInfo', params, artistSchema, q.runId, signal);
      if (!r.ok) return r;
      const a = r.value.artist;
      const summary = plainSummary(a.bio?.summary);
      const listeners = a.stats?.listeners;
      const info: ArtistInfo = {
        artist: clip(a.name, 200),
        ...(a.url !== undefined ? { url: a.url } : {}),
        ...(listeners !== undefined ? { listeners } : {}),
        tags: a.tags.slice(0, 8).map((x) => clip(x, 40)),
        similar: (a.similar?.artist ?? []).slice(0, 8).map((x) => clip(x.name, 120)),
        ...(summary !== undefined ? { summary } : {}),
      };
      keep(key, info);
      return ok(info);
    },
  };
}
