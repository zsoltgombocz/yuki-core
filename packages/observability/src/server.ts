import {
  mindEvents,
  mindEventsAfter,
  mindGraph,
  mindIdeas,
  mindNodeDetail,
  mindThoughts,
  mindTimeline,
} from './mind-queries.js';
import { listProductions, productionDetail } from './production-queries.js';
import { contentDetail, contentImage, listContent } from './content-queries.js';
import { loadFormats } from '@yuki/persona';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readLivePersona } from './persona-files.js';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Clock, Config, Logger, Result } from '@yuki/kernel';
import { isAllowedApiHost, localDayKey, toError } from '@yuki/kernel';
import { ACTIVITY_LOG_CATEGORIES } from '@yuki/memory';
import type {
  ActivityLogCategory,
  ActivityLogFilter,
  LogFilter,
  LogStore,
  ActivityLogRepository,
  StoredLogEvent,
  TraceStore,
} from '@yuki/memory';
import type { z } from 'zod';
import {
  CONTRACT_VERSION,
  type ErrorBody,
  type LogEvent,
  type BackupStatus,
  type ConfigView,
  type OpenPromiseItem,
  type ClosedPromiseItem,
  type Status,
  costsQuerySchema,
  contentQuerySchema,
  emptyQuerySchema,
  exportQuerySchema,
  runExportQuerySchema,
  jobsQuerySchema,
  logStreamQuerySchema,
  logsQuerySchema,
  activityLogQuerySchema,
  remindersQuerySchema,
  turnsQuerySchema,
  mindGraphQuerySchema,
  mindEventsQuerySchema,
  mindStreamQuerySchema,
  mindExportQuerySchema,
  analysisQuerySchema,
  thoughtsQuerySchema,
  memoriesQuerySchema,
  searchQuerySchema,
  turnStatsQuerySchema,
  activityLogStatsQuerySchema,
  mergesQuerySchema,
  mindTimelineQuerySchema,
  talkMessageParamsSchema,
  talkDiscordLoginParamsSchema,
  talkSpeechParamsSchema,
  talkTranscribeParamsSchema,
  talkDeleteMeParamsSchema,
  type TalkDeleted,
  type TalkMyData,
  type TalkSessions,
  type StageProfileContract,
  type TalkMessage,
  type TalkVoice,
  type TalkStreamEvent,
} from './contracts.js';
import { listMerges } from './merge-queries.js';
import { queryMemories, readMemoryDetail } from './memory-queries.js';
import { listPeople, readPersonDetail } from './people-queries.js';
import { globalSearch } from './search-queries.js';
import {
  decodeCursor,
  encodeCursor,
  idCursorSchema,
  offsetCursorSchema,
  timeCursorSchema,
} from './cursor.js';
import {
  queryCosts,
  queryCostsByOrigin,
  queryCostsByModel,
  queryCostsByPurpose,
  queryJobs,
  queryReminders,
  queryTurns,
  turnStats,
  readRunDetail,
  resolveLanes,
  resolvePersons,
  resolveRunId,
  type QueryContext,
} from './queries.js';
import { ROUTES, type RouteDef, type RouteId } from './routes.js';
import { buildExport, exportFileName } from './export.js';
import { buildMindExport, mindExportFileName } from './mind-export.js';
import { buildRunExport, runExportFileName } from './run-export.js';
import { buildAnalysis, type AnalysisSettings } from './analysis.js';
import { analysisBundleFileName, buildAnalysisBundle } from './analysis-bundle.js';
import type { MindApiProviders } from './mind2-providers.js';
import {
  analysisBundleQuerySchema,
  audienceOnlyQuerySchema,
  conversationsQuerySchema,
  healthActivityQuerySchema,
  liveStreamQuerySchema,
  mindNodesQuerySchema,
  mindStateQuerySchema,
  mindStepsQuerySchema,
  type AttentionItem,
  type LiveEvent,
} from './mind2-contracts.js';
import {
  allowedMoves,
  audienceOf,
  laneTitle,
  listItem,
  personOfAudienceId,
  readAttention,
  readCapabilities,
  readConversations,
  readFronts,
  readHealthActivity,
  readMindNodes,
  readMindState,
  readPersonNow,
  readStimuli,
  visibleTo,
  withStepRefs,
} from './mind2-queries.js';
import { listMindSteps, mindStepsAfter } from './mind-steps.js';
import { label as labelOfJson } from './mind-rows.js';
import { PUBLIC, privateTo, type Audience } from '@yuki/memory';

/** Dependencies of {@link createObservabilityApi}. */
export type ObservabilityApiDeps = {
  config: Config['observability']['api'];
  /**
   * Which routes this listener serves. `admin` (default): every route but the talk page's,
   * with the owner's token. `talk`: only `/api/v1/talk/*`, with the talk app's token; it can
   * listen where the talk app reaches it (another host over a private network) because it
   * serves nothing of hers but the talk page.
   */
  surface?: 'admin' | 'talk';
  /**
   * The bearer token of this listener (from the environment, never from config or the DB):
   * the owner's on `admin`, the talk app's on `talk`.
   */
  token: string;
  clock: Clock;
  logger: Logger;
  query: QueryContext;
  traces?: Pick<TraceStore, 'read'>;
  logs?: Pick<LogStore, 'query' | 'tail' | 'lastId'>;
  /** Called after new log events are stored; returns an unsubscribe function. */
  subscribeLogs?: (listener: () => void) => () => void;
  activityLog: Pick<ActivityLogRepository, 'query' | 'counts'>;
  /** Live status without the contract version. */
  status: () => Omit<Status, 'contractVersion'>;
  /** The persona dir, read for `GET /api/v1/persona`; absent: 503. */
  personaDir?: string;
  /** The live config file for `GET /api/v1/config`; absent: 503. */
  configView?: () => ConfigView;
  /** The backup state for `GET /api/v1/backup`; absent: 503. */
  backup?: () => BackupStatus;
  /** Every open promise for `GET /api/v1/promises`; absent: 503. */
  promises?: () => OpenPromiseItem[];
  /** Promises closed or dropped in the last 7 days, for the same route. */
  closedPromises?: () => ClosedPromiseItem[];
  /** The inner life's daily cap in USD, for the mind export's days; absent: null there. */
  innerLifeCapUsd?: number;
  /** The settings `GET /api/v1/analysis` compares against; absent: 503. */
  analysis?: AnalysisSettings;
  /** The talk page (on the `talk` surface); absent: its routes answer 503. */
  talk?: TalkApi;
  /** The talk page's sessions for the owner (`GET /api/v1/talk-sessions`). */
  talkSessions?: () => TalkSessions;
  /**
   * The live parts of the one-mind runtime the monitor endpoints read (stimulus queue,
   * senses, the mind store's person "now", update and doctor info); each absent part makes
   * its endpoint answer an empty but valid document.
   */
  mindApi?: MindApiProviders;
  /** Extra settings written into the analysis bundle (numbers, switches, model ids; never secrets). */
  bundleSettings?: Record<string, number | boolean | string | null>;
};

/** Who talks on the page: the person of a session. */
export type TalkSessionInfo = { sessionId: string; personId: string; personName: string };

/** Messages an approved request may still send today (since 2.42.0). */
export type TalkAllowance = { limit: number; left: number; resetsAt: string };

/** The talk page as the API serves it (wired by the daemon when `talk.enabled`). */
export type TalkApi = {
  /**
   * Log in with Discord: the talk app's OAuth access token for the visitor. A session only for
   * a Discord id the config lets in, as the person that account is.
   */
  loginDiscord(
    accessToken: string,
    opts?: { adultConfirmed?: boolean },
  ): Promise<
    Result<
      { session: string; sessionId: string; personName: string },
      {
        code: 'not_allowed' | 'unavailable' | 'rate_limited' | 'pending' | 'adult_required';
        message: string;
      }
    >
  >;
  /** The live session of a session token. */
  session(token: string): TalkSessionInfo | undefined;
  /** A message from a session's person: published like any front's message. */
  send(
    session: TalkSessionInfo,
    text: string,
    images?: readonly { mime: string; bytes: Uint8Array }[],
  ): Result<{ eventId: string; allowance?: TalkAllowance }, { code: string; message: string }>;
  /**
   * Messages the session's person may still send today; undefined for the accounts on the
   * owner's list, which have no daily limit (since 2.42.0).
   */
  allowance(session: TalkSessionInfo): TalkAllowance | undefined;
  /** The newest messages of a person's page, oldest first. */
  history(personId: string): TalkMessage[];
  /** Watch a person's page; returns the function that stops it. */
  subscribe(personId: string, listener: (e: TalkStreamEvent) => void): () => void;
  /** Her avatar's body language. */
  stageProfile(): StageProfileContract;
  /** What the page may do with her voice (for this session's person, when given). */
  voice(session?: TalkSessionInfo): TalkVoice;
  /** One piece of one of her replies on the session person's page, as audio. */
  speech(
    session: TalkSessionInfo,
    id: string,
    part: number,
  ): Promise<Result<{ audio: Uint8Array; mediaType: string }, TalkVoiceError>>;
  /** The words of a recording from the session's person (not kept). */
  transcribe(
    session: TalkSessionInfo,
    audio: Uint8Array,
    format: string,
  ): Promise<Result<{ text: string }, TalkVoiceError>>;
  /** The session person's own data, only what is private to them alone (since 2.41.0). */
  myData(session: TalkSessionInfo): TalkMyData;
  /**
   * Delete the session person's data and end their sessions (since 2.41.0). Refused for an
   * account on the owner's list (`talk.discord_login`).
   */
  deleteMe(
    session: TalkSessionInfo,
  ): Result<TalkDeleted, { code: 'listed_account'; message: string }>;
};

/** Why a voice request of the talk page failed. */
export type TalkVoiceError = {
  code: 'off' | 'not_found' | 'rate_limited' | 'too_large' | 'budget' | 'failed';
  message: string;
};

const VOICE_STATUS: Record<TalkVoiceError['code'], number> = {
  off: 503,
  not_found: 404,
  rate_limited: 429,
  too_large: 413,
  budget: 402,
  failed: 502,
};

/** The observability API. */
export interface ObservabilityApi {
  /** Listen on the configured host and port; resolves with the bound address. */
  start(): Promise<{ host: string; port: number }>;
  /** Close streams and the listener. */
  stop(): Promise<void>;
}

const DEFAULT_LIMIT = 50;
/** Largest JSON request body (a recording to transcribe has its own limit). */
const JSON_BODY_BYTES = 65_536;
/** Largest talk message body: text and a few pictures the page has scaled down. */
const TALK_MESSAGE_BODY_BYTES = 12_000_000;
/** Largest recording body: about 1.5 MB of audio as base64. */
const TRANSCRIBE_BODY_BYTES = 2_100_000;
const STREAMING = Symbol('streaming');
const PING_MS = 15_000;
/** How often the mind stream looks for new events. */
const MIND_POLL_MS = 3_000;
const STREAM_BATCH = 500;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorBody['error']['code'],
    message: string,
    readonly issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

const gzipAsync = promisify(gzip);

/** Create the API. Binds only to one IP address, never a wildcard (checked again here). */
export function createObservabilityApi(deps: ObservabilityApiDeps): ObservabilityApi {
  const cfg = deps.config;
  if (!isAllowedApiHost(cfg.host))
    throw new Error(`observability.api.host ${cfg.host} is not one IP address of this host`);
  if (deps.token.length < 32)
    throw new Error('observability API token is shorter than 32 characters');
  const tokenDigest = digest(deps.token);
  const log = deps.logger;
  const buckets = new Map<string, { tokens: number; at: number }>();
  const streams = new Set<() => void>();
  let server: Server | undefined;

  const limitOf = (n: number | undefined): number =>
    Math.min(n ?? DEFAULT_LIMIT, cfg.max_page_size);

  const rateLimited = (remote: string): boolean => {
    const now = deps.clock.nowMs();
    const cap = cfg.rate_limit_per_minute;
    const b = buckets.get(remote) ?? { tokens: cap, at: now };
    b.tokens = Math.min(cap, b.tokens + ((now - b.at) * cap) / 60_000);
    b.at = now;
    if (buckets.size > 1000 && !buckets.has(remote)) buckets.clear();
    buckets.set(remote, b);
    if (b.tokens < 1) return true;
    b.tokens -= 1;
    return false;
  };

  const surface = deps.surface ?? 'admin';
  /** Whether a request carries this listener's token. */
  const hasToken = (req: IncomingMessage): boolean => {
    const h = req.headers.authorization;
    const m = typeof h === 'string' ? /^Bearer (.+)$/.exec(h) : null;
    return m?.[1] !== undefined && timingSafeEqual(digest(m[1]), tokenDigest);
  };

  const corsHeaders = (req: IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !cfg.cors_origins.some((o) => new URL(o).origin === origin))
      return {};
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'authorization, last-event-id',
      'access-control-allow-methods': 'GET',
      'access-control-max-age': '600',
      vary: 'Origin',
    };
  };

  const baseHeaders = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-yuki-contract': CONTRACT_VERSION,
  };

  const sendJson = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    body: unknown,
  ): number => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      ...baseHeaders,
      ...corsHeaders(req),
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(text)),
      ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : text);
    return Buffer.byteLength(text);
  };

  /** Send a JSON document as a gzip download, compressed off the main thread; the response goes out when it is ready. */
  const sendDownload = (
    req: IncomingMessage,
    res: ServerResponse,
    text: string,
    fileName: string,
    what: string,
    fields: Record<string, unknown>,
  ): void => {
    void gzipAsync(Buffer.from(text, 'utf8')).then(
      (body) => {
        res.writeHead(200, {
          ...baseHeaders,
          ...corsHeaders(req),
          'content-type': 'application/gzip',
          'content-length': String(body.byteLength),
          'content-disposition': `attachment; filename="${fileName}"`,
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        log.info(
          {
            module: 'api',
            ...fields,
            bytes: Buffer.byteLength(text),
            gzipBytes: body.byteLength,
          },
          what,
        );
      },
      (e: unknown) => {
        log.error({ module: 'api', err: toError(e) }, `${what} failed`);
        if (!res.headersSent)
          sendJson(req, res, 500, { error: { code: 'internal', message: 'export failed' } });
        else res.destroy();
      },
    );
  };

  /** A page that fits `max_response_bytes`: items are dropped from the end, the cursor follows the last kept one. */
  /** The audience of a monitor read; an id without a colon must name a person or talk session. */
  const audienceFor = (value: string | undefined): Audience | undefined => {
    if (value === undefined || value === 'public' || value.includes(':')) return audienceOf(value);
    const person = personOfAudienceId(deps.query.db, value);
    if (person === undefined)
      throw new HttpError(400, 'bad_request', 'audience names no person or talk session');
    return privateTo(person);
  };
  const fitPage = <T>(
    items: T[],
    more: boolean,
    cursorOf: (item: T) => string,
    extra: Record<string, unknown> = {},
  ): unknown => {
    const kept = [...items];
    let hasMore = more;
    for (;;) {
      const last = kept.at(-1);
      const body = {
        items: kept,
        nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
        ...extra,
      };
      if (Buffer.byteLength(JSON.stringify(body)) <= cfg.max_response_bytes) return body;
      if (kept.length <= 1)
        throw new HttpError(413, 'too_large', 'response exceeds max_response_bytes');
      kept.splice(Math.max(1, Math.floor(kept.length / 2)));
      hasMore = true;
    }
  };

  const parseQuery = <T extends z.ZodType>(url: URL, schema: T): z.infer<T> => {
    const raw: Record<string, string> = {};
    for (const key of new Set(url.searchParams.keys())) {
      const all = url.searchParams.getAll(key);
      if (all.length > 1)
        throw new HttpError(400, 'bad_request', `query parameter ${key} given more than once`);
      raw[key] = all[0] ?? '';
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success)
      throw new HttpError(
        400,
        'bad_request',
        'invalid query parameters',
        parsed.error.issues.map((i) => ({
          path:
            i.path.map(String).join('.') ||
            (i.code === 'unrecognized_keys' ? i.keys.join(',') : ''),
          message: i.message,
        })),
      );
    if (parsed.data && typeof parsed.data === 'object') {
      const d = parsed.data as { since?: string; until?: string };
      if (
        d.since !== undefined &&
        d.until !== undefined &&
        Date.parse(d.since) >= Date.parse(d.until)
      )
        throw new HttpError(400, 'bad_request', 'since must be before until');
    }
    return parsed.data;
  };

  const cursorOr = <S extends z.ZodType>(
    cursor: string | undefined,
    schema: S,
  ): z.infer<S> | undefined => {
    if (cursor === undefined) return undefined;
    const c = decodeCursor(cursor, schema);
    if (c === undefined) throw new HttpError(400, 'bad_request', 'invalid cursor');
    return c;
  };

  const lanesOf = (q: {
    lane?: string | undefined;
    channel?: string | undefined;
  }): string[] | undefined => {
    if (q.lane !== undefined && q.channel !== undefined && q.lane !== q.channel)
      throw new HttpError(
        400,
        'bad_request',
        'lane and channel differ (channel is an alias of lane)',
      );
    const v = q.lane ?? q.channel;
    return v !== undefined ? resolveLanes(deps.query.db, deps.query.laneName, v) : undefined;
  };

  const logFilter = (
    q: z.infer<typeof logStreamQuerySchema> & { until?: string | undefined },
  ): LogFilter[] => {
    const lanes = lanesOf(q);
    const base: LogFilter = {
      ...(q.since !== undefined ? { since: q.since } : {}),
      ...(q.until !== undefined ? { until: q.until } : {}),
      ...(q.level !== undefined ? { level: q.level } : {}),
      ...(q.module !== undefined ? { module: q.module } : {}),
      ...(q.run_id !== undefined ? { runId: q.run_id } : {}),
      ...(q.event_id !== undefined ? { eventId: q.event_id } : {}),
      ...(q.q !== undefined ? { q: q.q } : {}),
    };
    return lanes ? lanes.map((lane) => ({ ...base, lane })) : [base];
  };

  const toLogEvent = (e: StoredLogEvent): LogEvent => ({ ...e });

  const requireLogs = (): Pick<LogStore, 'query' | 'tail' | 'lastId'> => {
    if (!deps.logs)
      throw new HttpError(503, 'unavailable', 'the log store is off (observability.log_store)');
    return deps.logs;
  };

  const activityFilter = (q: z.infer<typeof activityLogStatsQuerySchema>): ActivityLogFilter => ({
    ...(q.since !== undefined ? { since: q.since } : {}),
    ...(q.until !== undefined ? { until: q.until } : {}),
    ...(q.category !== undefined ? { category: q.category } : {}),
    ...(q.run_id !== undefined ? { runId: q.run_id } : {}),
    ...(q.person !== undefined ? { persons: resolvePersons(deps.query.db, q.person) } : {}),
    ...(q.q !== undefined ? { q: q.q } : {}),
  });

  type Handler = (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    params: Record<string, string>,
  ) => unknown;

  const handlers: Record<RouteId, Handler> = {
    listTurns: (_req, _res, url) => {
      const q = parseQuery(url, turnsQuerySchema);
      const limit = limitOf(q.limit);
      const lanes = lanesOf(q);
      const before = cursorOr(q.cursor, timeCursorSchema);
      const rows = queryTurns(
        deps.query,
        {
          ...(q.since !== undefined ? { since: q.since } : {}),
          ...(q.until !== undefined ? { until: q.until } : {}),
          ...(lanes ? { lanes } : {}),
          ...(q.person !== undefined ? { persons: resolvePersons(deps.query.db, q.person) } : {}),
          ...(q.outcome !== undefined ? { outcome: q.outcome } : {}),
          ...(q.kind !== undefined ? { kind: q.kind } : {}),
          ...(q.q !== undefined ? { q: q.q } : {}),
          ...(before ? { before } : {}),
          turnsOnly: true,
        },
        limit + 1,
      );
      const page = rows.slice(0, limit);
      const keys = new Map(page.map((r) => [r.summary, r.key]));
      return fitPage(
        page.map((r) => r.summary),
        rows.length > limit,
        (s) => encodeCursor(keys.get(s) ?? { t: '', r: 0 }),
      );
    },
    getTurnStats: (_req, _res, url) => {
      const q = parseQuery(url, turnStatsQuerySchema);
      const lanes = lanesOf(q);
      return turnStats(deps.query, {
        ...(q.since !== undefined ? { since: q.since } : {}),
        ...(q.until !== undefined ? { until: q.until } : {}),
        ...(lanes ? { lanes } : {}),
        ...(q.person !== undefined ? { persons: resolvePersons(deps.query.db, q.person) } : {}),
        ...(q.outcome !== undefined ? { outcome: q.outcome } : {}),
        ...(q.kind !== undefined ? { kind: q.kind } : {}),
        ...(q.q !== undefined ? { q: q.q } : {}),
        turnsOnly: true,
      });
    },
    getRun: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = readRunDetail(deps.query, params.id ?? '');
      if (!d) throw new HttpError(404, 'not_found', 'no such run');
      return d;
    },
    getRunTrace: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      // The owner token has the trust of the local operator (`yukictl trace`).
      const t = deps.traces?.read(params.id ?? '', { kind: 'operator' });
      if (!t)
        throw new HttpError(
          404,
          'not_found',
          'no trace for this run (traces off, expired, or not an agent run)',
        );
      return t;
    },
    getRunExport: (req, res, url, params) => {
      const q = parseQuery(url, runExportQuerySchema);
      const runId = params.id ?? '';
      const request = {
        runId,
        trace: q.trace === 'true',
        conversation: q.conversation === 'true',
      };
      const built = buildRunExport(
        {
          query: deps.query,
          activityLog: deps.activityLog,
          ...(deps.traces ? { traces: deps.traces } : {}),
        },
        request,
        cfg.export_max_bytes,
        deps.clock.now(),
      );
      if (!built.ok)
        throw new HttpError(
          built.error.code === 'too_large' ? 413 : 404,
          built.error.code,
          built.error.message,
        );
      sendDownload(req, res, built.value, runExportFileName(runId), 'api run export', request);
      return STREAMING;
    },
    getMessageRun: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const id = params.id ?? '';
      const runId = resolveRunId(deps.query.db, { id });
      if (runId === undefined || runId === id)
        throw new HttpError(404, 'not_found', 'no run for this message');
      return { messageId: id, runId };
    },
    listLogs: (_req, _res, url) => {
      const q = parseQuery(url, logsQuerySchema);
      const store = requireLogs();
      const limit = limitOf(q.limit);
      const before = cursorOr(q.cursor, idCursorSchema);
      const rows = logFilter(q)
        .flatMap((f) => store.query(before ? { ...f, beforeId: before.i } : f, limit + 1))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit + 1);
      return fitPage(rows.slice(0, limit).map(toLogEvent), rows.length > limit, (e) =>
        encodeCursor({ i: e.id }),
      );
    },
    streamLogs: (req, res, url) => {
      const q = parseQuery(url, logStreamQuerySchema);
      const store = requireLogs();
      if (streams.size >= cfg.max_streams)
        throw new HttpError(
          503,
          'unavailable',
          `too many live streams (max ${String(cfg.max_streams)})`,
        );
      const filters = logFilter(q);
      const header = req.headers['last-event-id'];
      const resume =
        q.after_id ??
        (typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined);
      let lastId = resume ?? store.lastId();
      let sent = 0;
      const opened = deps.clock.nowMs();
      res.writeHead(200, {
        ...baseHeaders,
        ...corsHeaders(req),
        'content-type': 'text/event-stream; charset=utf-8',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      let pending = false;
      const flush = (): void => {
        pending = false;
        for (;;) {
          const rows = filters
            .flatMap((f) => store.tail({ ...f, afterId: lastId }, STREAM_BATCH))
            .sort((a, b) => a.id - b.id)
            .slice(0, STREAM_BATCH);
          for (const e of rows) {
            res.write(
              `id: ${String(e.id)}\nevent: log\ndata: ${JSON.stringify(toLogEvent(e))}\n\n`,
            );
            lastId = e.id;
            sent++;
          }
          if (rows.length < STREAM_BATCH) break;
        }
      };
      const schedule = (): void => {
        if (pending) return;
        pending = true;
        queueMicrotask(flush);
      };
      const unsubscribe = deps.subscribeLogs?.(schedule) ?? (() => undefined);
      let ping = deps.clock.setTimeout(function beat() {
        res.write(': ping\n\n');
        ping = deps.clock.setTimeout(beat, PING_MS);
      }, PING_MS);
      const close = (): void => {
        if (!streams.has(close)) return;
        streams.delete(close);
        unsubscribe();
        deps.clock.clearTimeout(ping);
        log.info(
          {
            module: 'api',
            method: 'GET',
            path: url.pathname,
            status: 200,
            events: sent,
            ms: deps.clock.nowMs() - opened,
          },
          'api stream closed',
        );
        res.end();
      };
      streams.add(close);
      req.on('close', close);
      if (resume !== undefined) flush();
      return STREAMING;
    },
    listNaplo: (_req, _res, url) => {
      const q = parseQuery(url, activityLogQuerySchema);
      const limit = limitOf(q.limit);
      const before = cursorOr(q.cursor, idCursorSchema);
      const lanes = lanesOf(q);
      const base = {
        ...activityFilter(q),
        ...(before ? { beforeId: before.i } : {}),
      };
      const rows = (lanes ? lanes.map((lane) => ({ ...base, lane })) : [base])
        .flatMap((f) => deps.activityLog.query(f, limit + 1))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit + 1);
      return fitPage(rows.slice(0, limit), rows.length > limit, (e) => encodeCursor({ i: e.id }));
    },
    getActivityLogStats: (_req, _res, url) => {
      const q = parseQuery(url, activityLogStatsQuerySchema);
      const lanes = lanesOf(q);
      const base = activityFilter(q);
      const byCategory = Object.fromEntries(ACTIVITY_LOG_CATEGORIES.map((c) => [c, 0])) as Record<
        ActivityLogCategory,
        number
      >;
      for (const f of lanes ? lanes.map((lane) => ({ ...base, lane })) : [base]) {
        const c = deps.activityLog.counts(f);
        for (const k of ACTIVITY_LOG_CATEGORIES) byCategory[k] += c[k];
      }
      return { total: Object.values(byCategory).reduce((a, n) => a + n, 0), byCategory };
    },
    getCosts: (_req, _res, url) => {
      const q = parseQuery(url, costsQuerySchema);
      const range = {
        since: q.since ?? new Date(deps.clock.nowMs() - 30 * 86_400_000).toISOString(),
        ...(q.until !== undefined ? { until: q.until } : {}),
      };
      const limit = limitOf(q.limit);
      const offset = cursorOr(q.cursor, offsetCursorSchema)?.o ?? 0;
      const all = queryCosts(deps.query, {
        since: q.since ?? new Date(deps.clock.nowMs() - 30 * 86_400_000).toISOString(),
        ...(q.until !== undefined ? { until: q.until } : {}),
        ...(q.role !== undefined ? { role: q.role } : {}),
        ...(q.model !== undefined ? { model: q.model } : {}),
      }).filter(
        (r) =>
          q.q === undefined || `${r.role} ${r.model}`.toLowerCase().includes(q.q.toLowerCase()),
      );
      const page = all.slice(offset, offset + limit);
      const totals = {
        calls: all.reduce((a, r) => a + r.calls, 0),
        costUsd: Math.round(all.reduce((a, r) => a + r.costUsd, 0) * 1e6) / 1e6,
      };
      return fitPage(
        page,
        offset + limit < all.length,
        (r) => encodeCursor({ o: offset + page.indexOf(r) + 1 }),
        {
          totals,
          budget: deps.status().budget,
          byOrigin: queryCostsByOrigin(deps.query, range),
          byModel: queryCostsByModel(deps.query, range),
          byPurpose: queryCostsByPurpose(deps.query, range),
        },
      );
    },
    listReminders: (_req, _res, url) => {
      const q = parseQuery(url, remindersQuerySchema);
      const limit = limitOf(q.limit);
      const offset = cursorOr(q.cursor, offsetCursorSchema)?.o ?? 0;
      const lanes = lanesOf(q);
      const rows = queryReminders(
        deps.query,
        {
          ...(q.since !== undefined ? { since: q.since } : {}),
          ...(q.until !== undefined ? { until: q.until } : {}),
          ...(lanes ? { lanes } : {}),
          ...(q.person !== undefined ? { persons: resolvePersons(deps.query.db, q.person) } : {}),
          ...(q.status !== undefined ? { status: q.status } : {}),
          ...(q.q !== undefined ? { q: q.q } : {}),
        },
        offset,
        limit + 1,
      );
      const page = rows.slice(0, limit);
      return fitPage(page, rows.length > limit, (r) =>
        encodeCursor({ o: offset + page.indexOf(r) + 1 }),
      );
    },
    listJobs: (_req, _res, url) => {
      const q = parseQuery(url, jobsQuerySchema);
      const limit = limitOf(q.limit);
      const offset = cursorOr(q.cursor, offsetCursorSchema)?.o ?? 0;
      const rows = queryJobs(
        deps.query,
        {
          ...(q.since !== undefined ? { since: q.since } : {}),
          ...(q.until !== undefined ? { until: q.until } : {}),
          ...(q.outcome !== undefined ? { outcome: q.outcome } : {}),
          ...(q.q !== undefined ? { q: q.q } : {}),
        },
        offset,
        limit + 1,
      );
      const page = rows.slice(0, limit);
      return fitPage(page, rows.length > limit, (r) =>
        encodeCursor({ o: offset + page.indexOf(r) + 1 }),
      );
    },
    getExport: (req, res, url) => {
      const q = parseQuery(url, exportQuerySchema);
      const request = { from: q.from, to: q.to ?? q.from, traces: q.traces === 'true' };
      const built = buildExport(
        {
          query: deps.query,
          activityLog: deps.activityLog,
          ...(deps.logs ? { logs: deps.logs } : {}),
          ...(deps.traces ? { traces: deps.traces } : {}),
        },
        request,
        { maxDays: cfg.export_max_days, maxBytes: cfg.export_max_bytes },
        deps.clock.now(),
      );
      if (!built.ok)
        throw new HttpError(
          built.error.code === 'too_large' ? 413 : 400,
          built.error.code === 'too_large' ? 'too_large' : 'bad_request',
          built.error.message,
        );
      sendDownload(req, res, built.value, exportFileName(request), 'api export', {
        from: request.from,
        to: request.to,
        traces: request.traces,
      });
      return STREAMING;
    },
    getMindExport: (req, res, url) => {
      const q = parseQuery(url, mindExportQuerySchema);
      const request = { from: q.from, to: q.to ?? q.from };
      const built = buildMindExport(
        {
          query: deps.query,
          ...(deps.innerLifeCapUsd !== undefined ? { innerLifeCapUsd: deps.innerLifeCapUsd } : {}),
        },
        request,
        { maxDays: cfg.export_max_days, maxBytes: cfg.export_max_bytes },
        deps.clock.now(),
      );
      if (!built.ok)
        throw new HttpError(
          built.error.code === 'too_large' ? 413 : 400,
          built.error.code === 'too_large' ? 'too_large' : 'bad_request',
          built.error.message,
        );
      sendDownload(req, res, built.value, mindExportFileName(request), 'api mind export', request);
      return STREAMING;
    },
    getAnalysis: (_req, _res, url) => {
      const q = parseQuery(url, analysisQuerySchema);
      if (deps.analysis === undefined)
        throw new HttpError(503, 'unavailable', 'the analysis settings are not known here');
      const built = buildAnalysis(
        { query: deps.query, settings: deps.analysis },
        { from: q.from, to: q.to ?? q.from },
        deps.clock.now(),
      );
      if (!built.ok) throw new HttpError(400, 'bad_request', built.error.message);
      return built.value;
    },
    getPersona: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      if (deps.personaDir === undefined)
        throw new HttpError(503, 'unavailable', 'the persona dir is not configured');
      const r = readLivePersona(deps.personaDir);
      if (!r.ok) throw new HttpError(503, 'unavailable', `persona: ${r.error.message}`);
      return r.value;
    },
    listProductions: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const formats = deps.personaDir !== undefined ? loadFormats(deps.personaDir) : undefined;
      return listProductions(
        deps.query.db,
        deps.clock,
        formats?.ok === true ? (formats.value?.target_mix ?? null) : null,
      );
    },
    listContent: (_req, _res, url) => {
      const q = parseQuery(url, contentQuerySchema);
      return listContent(deps.query.db, deps.clock, q);
    },
    getContent: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = contentDetail(deps.query.db, deps.clock, params.id ?? '');
      if (!d) throw new HttpError(404, 'not_found', 'no such content item');
      return d;
    },
    getContentImage: (req, res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const img = contentImage(deps.query.db, deps.clock, params.id ?? '');
      if (!img) throw new HttpError(404, 'not_found', 'no picture for this content item');
      res.writeHead(200, {
        ...baseHeaders,
        ...corsHeaders(req),
        'content-type': img.mime,
        'content-length': String(img.bytes.byteLength),
      });
      res.end(req.method === 'HEAD' ? undefined : img.bytes);
      log.info(
        { module: 'api', path: url.pathname, status: 200, bytes: img.bytes.byteLength },
        'api content image',
      );
      return STREAMING;
    },
    getProduction: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = productionDetail(deps.query.db, deps.clock, params.id ?? '');
      if (!d) throw new HttpError(404, 'not_found', 'no such production');
      return d;
    },
    getMindTimeline: (_req, _res, url) => {
      const q = parseQuery(url, mindTimelineQuerySchema);
      return mindTimeline(deps.query.db, q.before, q.limit ?? 50);
    },
    getMindIdeas: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      return mindIdeas(deps.query.db);
    },
    listMerges: (_req, _res, url) => {
      const q = parseQuery(url, mergesQuerySchema);
      return listMerges(deps.query.db, q);
    },
    getConfig: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      if (deps.configView === undefined)
        throw new HttpError(503, 'unavailable', 'the config file is not known here');
      try {
        return deps.configView();
      } catch {
        throw new HttpError(503, 'unavailable', 'the config file cannot be read');
      }
    },
    getBackup: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      if (deps.backup === undefined)
        throw new HttpError(503, 'unavailable', 'backups are not available here');
      return deps.backup();
    },
    getMindGraph: (_req, _res, url) => {
      const q = parseQuery(url, mindGraphQuerySchema);
      return mindGraph(deps.query.db, {
        nowIso: deps.clock.now().toISOString(),
        ...(q.to !== undefined ? { to: q.to } : {}),
        ...(q.types !== undefined ? { types: q.types.split(',').filter((t) => t !== '') } : {}),
      });
    },
    listMindEvents: (_req, _res, url) => {
      const q = parseQuery(url, mindEventsQuerySchema);
      return mindEvents(deps.query.db, q.after ?? 0, q.limit ?? 1000);
    },
    getMindNode: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = mindNodeDetail(deps.query.db, params.id ?? '');
      if (!d) throw new HttpError(404, 'not_found', 'no such node');
      return d;
    },
    listThoughts: (_req, _res, url) => {
      const q = parseQuery(url, thoughtsQuerySchema);
      return mindThoughts(deps.query.db, q.before, q.limit ?? 100);
    },
    streamMind: (req, res, url) => {
      const q = parseQuery(url, mindStreamQuerySchema);
      if (streams.size >= cfg.max_streams)
        throw new HttpError(
          503,
          'unavailable',
          `too many live streams (max ${String(cfg.max_streams)})`,
        );
      const header = req.headers['last-event-id'];
      const resume =
        q.after_id ??
        (typeof header === 'string' && /^\d+$/.test(header) ? Number(header) : undefined);
      let lastId =
        resume ??
        deps.query.db
          .prepare<[], { id: number | null }>('SELECT max(id) AS id FROM mind_events')
          .get()?.id ??
        0;
      res.writeHead(200, {
        ...baseHeaders,
        ...corsHeaders(req),
        'content-type': 'text/event-stream; charset=utf-8',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      // Her mind changes a few times a minute at most: a short poll is enough.
      const poll = (): void => {
        for (;;) {
          const rows = mindEventsAfter(deps.query.db, lastId, STREAM_BATCH);
          for (const e of rows) {
            res.write(`id: ${String(e.id)}\nevent: mind\ndata: ${JSON.stringify(e)}\n\n`);
            lastId = e.id;
          }
          if (rows.length < STREAM_BATCH) break;
        }
      };
      let beats = 0;
      let timer = deps.clock.setTimeout(function tick() {
        poll();
        beats++;
        if (beats % Math.round(PING_MS / MIND_POLL_MS) === 0) res.write(': ping\n\n');
        timer = deps.clock.setTimeout(tick, MIND_POLL_MS);
      }, MIND_POLL_MS);
      const close = (): void => {
        if (!streams.has(close)) return;
        streams.delete(close);
        deps.clock.clearTimeout(timer);
        res.end();
      };
      streams.add(close);
      req.on('close', close);
      if (resume !== undefined) poll();
      return STREAMING;
    },
    getMindState: (_req, _res, url) => {
      const q = parseQuery(url, mindStateQuerySchema);
      const audience = audienceFor(q.audience);
      return readMindState(
        deps.query.db,
        deps.traces,
        deps.query.laneName,
        {
          ...(audience ? { audience } : {}),
          ...(q.person !== undefined ? { person: q.person } : {}),
          ...(q.lane !== undefined ? { lane: q.lane } : {}),
        },
        deps.clock.nowMs(),
      );
    },
    listMindSteps: (_req, _res, url) => {
      const q = parseQuery(url, mindStepsQuerySchema);
      const limit = limitOf(q.limit);
      const before = cursorOr(q.cursor, idCursorSchema);
      const audience = audienceFor(q.audience);
      const rows = listMindSteps(
        deps.query.db,
        {
          ...(q.since !== undefined ? { sinceMs: Date.parse(q.since) } : {}),
          ...(q.until !== undefined ? { untilMs: Date.parse(q.until) } : {}),
          ...(q.kind !== undefined ? { kind: q.kind } : {}),
          ...(q.rejected === 'true' ? { rejectedOnly: true } : {}),
          ...(before ? { beforeId: before.i } : {}),
          ...(audience ? { audience } : {}),
        },
        limit + 1,
      );
      return fitPage(
        withStepRefs(deps.query.db, rows.slice(0, limit), audience),
        rows.length > limit,
        (st) => encodeCursor({ i: st.id }),
      );
    },
    getMindStimuli: (_req, _res, url) => {
      const q = parseQuery(url, audienceOnlyQuerySchema);
      return readStimuli(deps.mindApi ?? {}, audienceFor(q.audience));
    },
    getMindCapabilities: (_req, _res, url) => {
      const q = parseQuery(url, audienceOnlyQuerySchema);
      return readCapabilities(deps.query.db, audienceFor(q.audience));
    },
    listMindNodes: (_req, _res, url) => {
      const q = parseQuery(url, mindNodesQuerySchema);
      const limit = limitOf(q.limit);
      const offset = cursorOr(q.cursor, offsetCursorSchema)?.o ?? 0;
      const audience = audienceFor(q.audience);
      const rows = readMindNodes(
        deps.query.db,
        {
          ...(q.type !== undefined ? { types: q.type.split(',') } : {}),
          ...(q.phase !== undefined ? { phase: q.phase } : {}),
          ...(q.person !== undefined ? { person: q.person } : {}),
          ...(audience ? { audience } : {}),
        },
        limit + 1,
        offset,
      ).map((n) => ({ ...listItem(n), allowed: allowedMoves(n.type, n.status) }));
      const page = rows.slice(0, limit);
      return {
        items: page,
        nextCursor: rows.length > limit ? encodeCursor({ o: offset + page.length }) : null,
      };
    },
    getPersonNow: (_req, _res, url, params) => {
      const q = parseQuery(url, audienceOnlyQuerySchema);
      const now = readPersonNow(
        deps.query.db,
        deps.mindApi ?? {},
        params.id ?? '',
        audienceFor(q.audience),
        deps.clock.nowMs(),
      );
      if (!now) throw new HttpError(404, 'not_found', 'no such person');
      return now;
    },
    getFronts: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      return readFronts(deps.query.db, deps.mindApi ?? {}, deps.clock.nowMs());
    },
    listConversations: (_req, _res, url) => {
      const q = parseQuery(url, conversationsQuerySchema);
      const audience = audienceFor(q.audience);
      return {
        items: readConversations(
          deps.query.db,
          deps.query.laneName,
          {
            ...(q.active !== undefined ? { active: q.active === 'true' } : {}),
            ...(audience ? { audience } : {}),
            ...(q.messages !== undefined ? { messages: q.messages } : {}),
            limit: limitOf(q.limit),
          },
          deps.clock.nowMs(),
        ),
      };
    },
    getAttention: (_req, _res, url) => {
      const q = parseQuery(url, audienceOnlyQuerySchema);
      const audience = audienceFor(q.audience);
      const st = deps.status();
      const backup = deps.backup?.();
      const problem = backup?.targets.find((t) => t.lastProblem);
      const stale = deps.promises?.().filter((p) => p.stale);
      const result = readAttention(
        deps.query.db,
        {
          providers: deps.mindApi ?? {},
          budget: st.budget,
          ...(backup !== undefined
            ? {
                backup: {
                  failed:
                    problem?.lastProblem !== undefined &&
                    problem.lastProblem !== null &&
                    (problem.backup === null || problem.backup.at < problem.lastProblem.at),
                  detail: problem?.lastProblem?.message ?? null,
                  at: problem?.lastProblem?.at ?? null,
                },
              }
            : {}),
          ...(stale !== undefined
            ? {
                stalePromises: stale.map((p) => ({
                  id: p.id,
                  content: p.content,
                  at: p.progressAt,
                })),
              }
            : {}),
        },
        audience,
        deps.clock.nowMs(),
        deps.query.ownerId,
      );
      // The warnings of the analysis of today (the owner's own: never for another audience).
      if (deps.analysis !== undefined && audience === undefined) {
        const today = localDayKey(deps.clock.now(), deps.query.timezone);
        const a = buildAnalysis(
          { query: deps.query, settings: deps.analysis },
          { from: today, to: today },
          deps.clock.now(),
        );
        if (a.ok)
          for (const w of a.value.warnings) {
            const item: AttentionItem = {
              id: `analysis_warning:${w.code}`,
              kind: 'analysis_warning',
              severity: 'info',
              title: w.text,
              detail: w.code,
              at: null,
              ref: null,
              visibility: deps.query.ownerId !== undefined ? privateTo(deps.query.ownerId) : PUBLIC,
            };
            result.items.push(item);
            result.counts.analysis_warning = (result.counts.analysis_warning ?? 0) + 1;
          }
      }
      return result;
    },
    getHealthActivity: (_req, _res, url) => {
      const q = parseQuery(url, healthActivityQuerySchema);
      return readHealthActivity(
        deps.query.db,
        deps.mindApi ?? {},
        { hours: q.hours ?? 24, days: q.days ?? 7 },
        deps.clock.nowMs(),
      );
    },
    streamLive: (req, res, url) => {
      const q = parseQuery(url, liveStreamQuerySchema);
      if (streams.size >= cfg.max_streams)
        throw new HttpError(
          503,
          'unavailable',
          `too many live streams (max ${String(cfg.max_streams)})`,
        );
      const audience = audienceFor(q.audience);
      const db = deps.query.db;
      const header = req.headers['last-event-id'];
      const resume =
        q.resume ??
        (typeof header === 'string' && /^\d{1,15}-\d{1,15}-\d{1,15}-\d{1,15}$/.test(header)
          ? header
          : undefined);
      const maxOf = (sql: string): number =>
        db.prepare<[], { id: number | null }>(sql).get()?.id ?? 0;
      const cur = resume
        ? resume.split('-').map(Number)
        : [
            maxOf('SELECT max(id) AS id FROM mind_events'),
            maxOf('SELECT max(id) AS id FROM mind_steps'),
            maxOf('SELECT max(id) AS id FROM activity_log_entries'),
            maxOf('SELECT max(rowid) AS id FROM messages'),
          ];
      let [m = 0, st = 0, a = 0, g = 0] = cur;
      const ownerOnly = deps.query.ownerId !== undefined ? privateTo(deps.query.ownerId) : PUBLIC;
      res.writeHead(200, {
        ...baseHeaders,
        ...corsHeaders(req),
        'content-type': 'text/event-stream; charset=utf-8',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const emit = (e: LiveEvent): void => {
        if (!visibleTo(e.visibility, audience)) return;
        res.write(
          `id: ${String(m)}-${String(st)}-${String(a)}-${String(g)}\nevent: live\ndata: ${JSON.stringify(e)}\n\n`,
        );
      };
      const poll = (): void => {
        try {
          pollOnce();
        } catch (e) {
          log.error({ module: 'api', err: toError(e) }, 'live stream poll failed');
        }
      };
      const pollOnce = (): void => {
        const batch: { e: LiveEvent; advance: () => void }[] = [];
        for (const r of db
          .prepare<
            [number, number],
            {
              id: number;
              ts: string;
              node_id: string | null;
              type: string;
              run_id: string | null;
              visibility_json: string;
              node_type: string | null;
            }
          >(
            'SELECT e.id, e.ts, e.node_id, e.type, e.run_id, e.visibility_json, n.type AS node_type FROM mind_events e LEFT JOIN mind_nodes n ON n.id = e.node_id WHERE e.id > ? ORDER BY e.id LIMIT ?',
          )
          .all(m, STREAM_BATCH))
          batch.push({
            e: {
              source: 'mind',
              id: String(r.id),
              ts: new Date(r.ts).toISOString(),
              title: `${r.node_type ?? 'mind'} ${r.type}`,
              runId: r.run_id,
              nodeId: r.node_id,
              lane: null,
              visibility: labelOfJson(r.visibility_json),
            },
            advance: () => (m = r.id),
          });
        for (const r of mindStepsAfter(db, st, STREAM_BATCH))
          batch.push({
            e: {
              source: 'step',
              id: String(r.id),
              ts: r.at,
              title: `step ${r.stimulus.kind}: ${r.actions.map((x) => `${String(x.action.kind)}${x.accepted ? '' : ' (refused)'}`).join(', ') || 'no action'}`,
              runId: r.runId,
              nodeId: r.stimulus.nodeId,
              lane: null,
              visibility: r.visibility,
            },
            advance: () => (st = r.id),
          });
        for (const r of db
          .prepare<
            [number, number],
            {
              id: number;
              ts: string;
              category: string;
              type: string;
              lane: string | null;
              run_id: string | null;
            }
          >(
            'SELECT id, ts, category, type, lane, run_id FROM activity_log_entries WHERE id > ? ORDER BY id LIMIT ?',
          )
          .all(a, STREAM_BATCH))
          batch.push({
            e: {
              source: 'activity',
              id: String(r.id),
              ts: new Date(r.ts).toISOString(),
              title: `${r.category} ${r.type}`,
              runId: r.run_id,
              nodeId: null,
              lane: r.lane,
              visibility: ownerOnly,
            },
            advance: () => (a = r.id),
          });
        for (const r of db
          .prepare<
            [number, number],
            {
              rowid: number;
              id: string;
              ts: string;
              role: string;
              channel: string;
              run_id: string | null;
              visibility_json: string;
            }
          >(
            'SELECT rowid, id, ts, role, channel, run_id, visibility_json FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?',
          )
          .all(g, STREAM_BATCH))
          batch.push({
            e: {
              source: 'message',
              id: r.id,
              ts: new Date(r.ts).toISOString(),
              title: `${r.role === 'yuki' ? 'she wrote' : 'message'} in ${laneTitle(deps.query.laneName, r.channel)}`,
              runId: r.run_id,
              nodeId: null,
              lane: r.channel,
              visibility: labelOfJson(r.visibility_json),
            },
            advance: () => (g = r.rowid),
          });
        batch.sort((x, y) => x.e.ts.localeCompare(y.e.ts));
        for (const b of batch) {
          b.advance();
          emit(b.e);
        }
      };
      let beats = 0;
      let timer = deps.clock.setTimeout(function tick() {
        poll();
        beats++;
        if (beats % Math.round(PING_MS / MIND_POLL_MS) === 0) res.write(': ping\n\n');
        timer = deps.clock.setTimeout(tick, MIND_POLL_MS);
      }, MIND_POLL_MS);
      const close = (): void => {
        if (!streams.has(close)) return;
        streams.delete(close);
        deps.clock.clearTimeout(timer);
        res.end();
      };
      streams.add(close);
      req.on('close', close);
      if (resume !== undefined) poll();
      return STREAMING;
    },
    getAnalysisBundle: (req, res, url) => {
      const q = parseQuery(url, analysisBundleQuerySchema);
      const request = { from: q.from, to: q.to ?? q.from, anonymize: q.anonymize === 'true' };
      const built = buildAnalysisBundle(
        {
          query: deps.query,
          ...(deps.traces ? { traces: deps.traces } : {}),
          ...(deps.bundleSettings ? { settings: deps.bundleSettings } : {}),
        },
        request,
        { maxDays: cfg.export_max_days, maxBytes: cfg.export_max_bytes },
        deps.clock.now(),
      );
      if (!built.ok)
        throw new HttpError(
          built.error.code === 'too_large' ? 413 : 400,
          built.error.code === 'too_large' ? 'too_large' : 'bad_request',
          built.error.message,
        );
      sendDownload(
        req,
        res,
        built.value,
        analysisBundleFileName(request),
        'api analysis bundle',
        request,
      );
      return STREAMING;
    },
    listPromises: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      if (deps.promises === undefined)
        throw new HttpError(503, 'unavailable', 'promises are not available here');
      return {
        items: deps.promises(),
        ...(deps.closedPromises ? { recentlyClosed: deps.closedPromises() } : {}),
      };
    },
    listMemories: (_req, _res, url) => {
      const q = parseQuery(url, memoriesQuerySchema);
      const limit = limitOf(q.limit);
      const offset = cursorOr(q.cursor, offsetCursorSchema)?.o ?? 0;
      const rows = queryMemories(
        deps.query.db,
        {
          ...(q.q !== undefined ? { q: q.q } : {}),
          ...(q.kind !== undefined ? { kind: q.kind } : {}),
          ...(q.status !== undefined ? { status: q.status } : {}),
          ...(q.person !== undefined ? { persons: resolvePersons(deps.query.db, q.person) } : {}),
        },
        offset,
        limit + 1,
      );
      const page = rows.slice(0, limit);
      return fitPage(page, rows.length > limit, (r) =>
        encodeCursor({ o: offset + page.indexOf(r) + 1 }),
      );
    },
    getMemory: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = readMemoryDetail(deps.query.db, params.id ?? '');
      if (!d) throw new HttpError(404, 'not_found', 'no such memory');
      return d;
    },
    listPeople: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      return { items: listPeople(deps.query, deps.promises?.()) };
    },
    getPerson: (_req, _res, url, params) => {
      parseQuery(url, emptyQuerySchema);
      const d = readPersonDetail(deps.query, params.id ?? '', deps.promises?.());
      if (!d) throw new HttpError(404, 'not_found', 'no such person');
      return d;
    },
    search: (_req, _res, url) => {
      const q = parseQuery(url, searchQuerySchema);
      return globalSearch(deps.query, q.q, q.limit ?? 5);
    },
    getStatus: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      return { contractVersion: CONTRACT_VERSION, ...deps.status() };
    },
    postTalkMessage: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      postJson(
        req,
        res,
        talkMessageParamsSchema,
        'a talk message is { text?, images? }: up to 8000 characters, pictures as base64',
        (body) => {
          const images = (body.images ?? []).map((im) => ({
            mime: im.mime,
            bytes: new Uint8Array(Buffer.from(im.data, 'base64')),
          }));
          const r = talk.send(session, body.text ?? '', images);
          if (!r.ok) {
            const code =
              r.error.code === 'daily_limit'
                ? 'daily_limit'
                : r.error.code === 'rate_limited'
                  ? 'rate_limited'
                  : 'bad_request';
            sendJson(req, res, code === 'bad_request' ? 400 : 429, {
              error: { code, message: r.error.message },
            });
            return;
          }
          sendJson(req, res, 202, {
            eventId: r.value.eventId,
            ...(r.value.allowance !== undefined ? { allowance: r.value.allowance } : {}),
          });
          log.info(
            { module: 'api', event_id: r.value.eventId, session: session.sessionId },
            'talk message taken',
          );
        },
        TALK_MESSAGE_BODY_BYTES,
      );
      return STREAMING;
    },
    loginTalkDiscord: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      postJson(
        req,
        res,
        talkDiscordLoginParamsSchema,
        'a Discord login is { accessToken }',
        (body) => {
          talk
            .loginDiscord(
              body.accessToken,
              body.adultConfirmed !== undefined ? { adultConfirmed: body.adultConfirmed } : {},
            )
            .then(
              (r) => {
                if (!r.ok) {
                  const status =
                    r.error.code === 'rate_limited'
                      ? 429
                      : r.error.code === 'unavailable'
                        ? 502
                        : 403;
                  sendJson(req, res, status, {
                    error: { code: r.error.code, message: r.error.message },
                  });
                  return;
                }
                sendJson(req, res, 200, r.value);
                log.info({ module: 'api', session: r.value.sessionId }, 'talk Discord login');
              },
              (e: unknown) => {
                log.error({ module: 'api', err: toError(e) }, 'talk Discord login failed');
                if (!res.headersSent)
                  sendJson(req, res, 500, {
                    error: { code: 'internal', message: 'internal error' },
                  });
              },
            );
        },
      );
      return STREAMING;
    },
    getTalkSession: (req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const s = needSession(req, talk);
      const allowance = talk.allowance(s);
      return {
        sessionId: s.sessionId,
        personName: s.personName,
        ...(allowance !== undefined ? { allowance } : {}),
      };
    },
    streamTalk: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      if (streams.size >= cfg.max_streams)
        throw new HttpError(
          503,
          'unavailable',
          `too many live streams (max ${String(cfg.max_streams)})`,
        );
      res.writeHead(200, {
        ...baseHeaders,
        ...corsHeaders(req),
        'content-type': 'text/event-stream; charset=utf-8',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      const unsubscribe = talk.subscribe(session.personId, (e) => {
        res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      });
      let timer = deps.clock.setTimeout(function ping() {
        res.write(': ping\n\n');
        timer = deps.clock.setTimeout(ping, PING_MS);
      }, PING_MS);
      const close = (): void => {
        if (!streams.has(close)) return;
        streams.delete(close);
        unsubscribe();
        deps.clock.clearTimeout(timer);
        res.end();
      };
      streams.add(close);
      req.on('close', close);
      return STREAMING;
    },
    getTalkHistory: (req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      return { items: talk.history(session.personId) };
    },
    getTalkVoice: (req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      return talk.voice(session);
    },
    postTalkSpeech: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      postJson(req, res, talkSpeechParamsSchema, 'speech is { id, part }', (body) => {
        talk.speech(session, body.id, body.part).then(
          (r) => {
            if (res.writableEnded) return;
            if (!r.ok) {
              sendJson(req, res, VOICE_STATUS[r.error.code], {
                error: { code: r.error.code, message: r.error.message },
              });
              return;
            }
            res.writeHead(200, {
              ...baseHeaders,
              ...corsHeaders(req),
              'content-type': r.value.mediaType,
              'content-length': String(r.value.audio.length),
              'cache-control': 'no-store',
            });
            res.end(Buffer.from(r.value.audio));
          },
          (e: unknown) => {
            log.error({ module: 'api', err: toError(e) }, 'talk speech failed');
            if (!res.headersSent)
              sendJson(req, res, 500, { error: { code: 'internal', message: 'internal error' } });
          },
        );
      });
      return STREAMING;
    },
    postTalkTranscribe: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      postJson(
        req,
        res,
        talkTranscribeParamsSchema,
        'a recording is { audio (base64), format }',
        (body) => {
          const audio = Buffer.from(body.audio, 'base64');
          talk.transcribe(session, new Uint8Array(audio), body.format).then(
            (r) => {
              if (res.writableEnded) return;
              if (!r.ok) {
                sendJson(req, res, VOICE_STATUS[r.error.code], {
                  error: { code: r.error.code, message: r.error.message },
                });
                return;
              }
              sendJson(req, res, 200, { text: r.value.text });
            },
            (e: unknown) => {
              log.error({ module: 'api', err: toError(e) }, 'talk transcription failed');
              if (!res.headersSent)
                sendJson(req, res, 500, { error: { code: 'internal', message: 'internal error' } });
            },
          );
        },
        TRANSCRIBE_BODY_BYTES,
      );
      return STREAMING;
    },
    getStageProfile: (req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      needSession(req, talk);
      return talk.stageProfile();
    },
    getTalkMyData: (req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      const data = talk.myData(session);
      log.info({ module: 'api', session: session.sessionId }, 'talk data downloaded');
      return data;
    },
    postTalkDeleteMe: (req, res, url) => {
      parseQuery(url, emptyQuerySchema);
      const talk = needTalk();
      const session = needSession(req, talk);
      postJson(req, res, talkDeleteMeParamsSchema, 'deleting needs { confirm: "DELETE" }', () => {
        const r = talk.deleteMe(session);
        if (!r.ok) {
          sendJson(req, res, 403, { error: { code: r.error.code, message: r.error.message } });
          return;
        }
        sendJson(req, res, 200, r.value);
        log.info({ module: 'api', session: session.sessionId }, 'talk data deleted');
      });
      return STREAMING;
    },
    getTalkSessions: (_req, _res, url) => {
      parseQuery(url, emptyQuerySchema);
      if (!deps.talkSessions) throw new HttpError(503, 'unavailable', 'no talk sessions here');
      return deps.talkSessions();
    },
  };

  /** The talk page, or 503 when it is off. */
  const needTalk = (): TalkApi => {
    if (deps.talk === undefined)
      throw new HttpError(503, 'unavailable', 'the talk page is off (talk.enabled)');
    return deps.talk;
  };

  /** The live session of the request's `x-talk-session` header, or 401. */
  const needSession = (req: IncomingMessage, talk: TalkApi): TalkSessionInfo => {
    const h = req.headers['x-talk-session'];
    const s = typeof h === 'string' && h.length <= 128 ? talk.session(h) : undefined;
    if (!s) throw new HttpError(401, 'no_session', 'missing, unknown or revoked talk session');
    return s;
  };

  /** Read and check a JSON body, then answer with `then`; a bad body gets 400 (or 413). */
  const postJson = <T>(
    req: IncomingMessage,
    res: ServerResponse,
    schema: z.ZodType<T>,
    shape: string,
    then: (body: T) => void,
    maxBytes = JSON_BODY_BYTES,
  ): void => {
    readJsonBody(req, maxBytes).then(
      (raw) => {
        if (res.writableEnded) return;
        const body = schema.safeParse(raw);
        if (!body.success) {
          sendJson(req, res, 400, { error: { code: 'bad_request', message: shape } });
          return;
        }
        then(body.data);
      },
      (e: unknown) => {
        const he = e instanceof HttpError ? e : new HttpError(400, 'bad_request', 'bad body');
        if (!res.headersSent)
          sendJson(req, res, he.status, { error: { code: he.code, message: he.message } });
      },
    );
  };

  /** A JSON request body of at most `maxBytes` (64 KiB unless a route says otherwise). */
  const readJsonBody = (req: IncomingMessage, maxBytes: number): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const type = req.headers['content-type'] ?? '';
      if (!/^application\/json\b/i.test(type)) {
        req.resume();
        reject(new HttpError(400, 'bad_request', 'the body must be application/json'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          reject(
            new HttpError(413, 'too_large', `the body is larger than ${String(maxBytes)} bytes`),
          );
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          reject(new HttpError(400, 'bad_request', 'the body is not JSON'));
        }
      });
      req.on('error', reject);
    });

  // The talk routes live only on the talk listener, and the talk listener has nothing else:
  // its token, even stolen, reads nothing of hers.
  const isTalkRoute = (r: RouteDef): boolean => r.path.startsWith('/api/v1/talk/');
  const matchers = ROUTES.filter((r) => isTalkRoute(r) === (surface === 'talk')).map(
    (r: RouteDef) => {
      const names: string[] = [];
      const re = new RegExp(
        `^${r.path.replace(/\{(\w+)\}/g, (_m, n: string) => (names.push(n), '([^/]+)'))}$`,
      );
      return { route: r, re, names };
    },
  );

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const started = deps.clock.nowMs();
    const remote = req.socket.remoteAddress ?? '?';
    const url = new URL(req.url ?? '/', 'http://api.local');
    let status = 200;
    let bytes = 0;
    let streaming = false;
    try {
      if (rateLimited(remote)) {
        res.setHeader('retry-after', '60');
        throw new HttpError(429, 'rate_limited', 'too many requests');
      }
      if (req.method === 'OPTIONS' && Object.keys(corsHeaders(req)).length > 0) {
        res.writeHead(204, { ...baseHeaders, ...corsHeaders(req) });
        res.end();
        status = 204;
        return;
      }
      if (!hasToken(req)) throw new HttpError(401, 'unauthorized', 'missing or wrong bearer token');
      const hit = matchers
        .map((m) => ({ m, match: m.re.exec(url.pathname) }))
        .find((x) => x.match !== null);
      // Everything reads, except the routes that say otherwise (the talk page's messages).
      const writes = hit?.m.route.method === 'POST';
      if (writes ? req.method !== 'POST' : req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('allow', writes ? 'POST' : 'GET, HEAD');
        throw new HttpError(
          405,
          'method_not_allowed',
          writes ? 'this route takes POST' : 'this API is read-only',
        );
      }
      if (!hit?.match) throw new HttpError(404, 'not_found', 'no such endpoint');
      const params: Record<string, string> = {};
      hit.m.names.forEach((n, i) => {
        const raw = decodeURIComponent(hit.match?.[i + 1] ?? '');
        const schema = hit.m.route.params?.[n];
        if (schema && !schema.safeParse(raw).success)
          throw new HttpError(400, 'bad_request', `invalid path parameter ${n}`);
        params[n] = raw;
      });
      const body = handlers[hit.m.route.id as RouteId](req, res, url, params);
      if (body === STREAMING) {
        streaming = true;
        log.info(
          { module: 'api', method: req.method, path: url.pathname, query: url.search, remote },
          'api stream opened',
        );
        return;
      }
      const text = JSON.stringify(body);
      if (Buffer.byteLength(text) > cfg.max_response_bytes)
        throw new HttpError(
          413,
          'too_large',
          'response exceeds max_response_bytes; use yukictl for this one',
        );
      bytes = sendJson(req, res, 200, body);
    } catch (e) {
      const he = e instanceof HttpError ? e : new HttpError(500, 'internal', 'internal error');
      if (!(e instanceof HttpError))
        log.error({ module: 'api', err: toError(e), path: url.pathname }, 'api handler failed');
      status = he.status;
      bytes = sendJson(req, res, he.status, {
        error: { code: he.code, message: he.message, ...(he.issues ? { issues: he.issues } : {}) },
      });
    } finally {
      // Every access is logged; never the token.
      if (!streaming)
        log.info(
          {
            module: 'api',
            method: req.method,
            path: url.pathname,
            query: url.search,
            status,
            bytes,
            ms: deps.clock.nowMs() - started,
            remote,
          },
          'api access',
        );
    }
  };

  return {
    start() {
      return new Promise((resolve, reject) => {
        const s = createServer(handle);
        s.headersTimeout = 10_000;
        s.requestTimeout = 30_000;
        s.once('error', reject);
        s.listen({ host: cfg.host, port: cfg.port, exclusive: true }, () => {
          s.off('error', reject);
          server = s;
          const a = s.address() as AddressInfo;
          log.info(
            { module: 'api', surface, host: a.address, port: a.port },
            surface === 'talk' ? 'talk API listening' : 'observability API listening',
          );
          resolve({ host: a.address, port: a.port });
        });
      });
    },
    stop() {
      for (const close of [...streams]) close();
      const s = server;
      server = undefined;
      if (!s) return Promise.resolve();
      return new Promise((resolve) => {
        s.close(() => {
          resolve();
        });
        s.closeAllConnections();
      });
    },
  };
}
