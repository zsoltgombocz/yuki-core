import type { Clock, Config, IdGenerator, Logger, PersonId } from '@yuki/kernel';
import {
  createApiCallRepository,
  createXStore,
  episodeOfPercept,
  perceptOfEpisode,
  privateTo,
  purgeMindNodes,
  type ContentRepository,
  type Db,
} from '@yuki/memory';
import {
  createXHttpClient,
  createXModule,
  createXSense,
  createXService,
  type CapabilityModule,
  type XClient,
  type XSense,
  type XService,
} from '@yuki/capabilities';
import type { ExtraAttention } from '@yuki/observability';

/** What {@link createXReading} needs from the daemon. */
export type XReadingDeps = {
  db: Db;
  clock: Clock;
  ids: IdGenerator;
  content: ContentRepository;
  ownerId: PersonId;
  /** The app's bearer token (from the environment). */
  bearerToken: string | undefined;
  /** Injected in tests; absent: the real HTTP client (when the token is set). */
  client?: XClient;
  quiet: () => boolean;
  budgetStopped: () => boolean;
  dayStart: () => string;
  /** Posts that mention her wait for a decision (episode ids only). */
  onPending: (episodeIds: string[]) => void;
  onCapReached: (spend: { monthUsd: number; capUsd: number }) => void;
  logger: Logger;
};

/** The X capability as the daemon runs it. */
export type XReading = { service: XService; module: CapabilityModule; sense: XSense };

/**
 * Reading X (`x.enabled`): the X service, its capability module (missing while
 * no token is set) and its sense. Undefined when X is off. The token lives
 * only in the HTTP client's Authorization header.
 */
export function createXReading(config: Config, deps: XReadingDeps): XReading | undefined {
  if (!config.x.enabled) return undefined;
  const token = deps.bearerToken;
  const client =
    deps.client ??
    (token !== undefined && token !== ''
      ? createXHttpClient({ bearerToken: token, nowMs: () => deps.clock.nowMs() })
      : undefined);
  if (!client)
    deps.logger.warn(
      { env: config.x.bearer_token_env },
      'x.enabled is on but the bearer token is not set: reading X stays missing',
    );
  const service = createXService({
    client,
    store: createXStore(deps.db, { clock: deps.clock }),
    apiCalls: createApiCallRepository(deps.db, { clock: deps.clock, ids: deps.ids }),
    content: deps.content,
    episodeOf: (id) => episodeOfPercept(deps.db, id),
    perceptOf: (id) => perceptOfEpisode(deps.db, id),
    purgeEpisode: (id) => {
      purgeMindNodes(deps.db, [id], '[deleted]');
    },
    config: config.x,
    clock: deps.clock,
    logger: deps.logger,
    quiet: deps.quiet,
    budgetStopped: deps.budgetStopped,
    dayStart: deps.dayStart,
    onCapReached: deps.onCapReached,
  });
  service.applyOptOut();
  return {
    service,
    module: createXModule({ service, ownerId: deps.ownerId }),
    sense: createXSense({
      service,
      clock: deps.clock,
      logger: deps.logger,
      pollMinutes: config.x.poll_minutes,
      onPending: deps.onPending,
    }),
  };
}

/** The X sense on the fronts page: connected, last poll, mentions waiting, a code-written detail. */
export function xFront(service: XService): {
  source: string;
  name: string;
  connected: boolean;
  lastEventAt?: string;
  backlog: number;
  detail?: string;
} {
  const h = service.health();
  return {
    source: 'x',
    name: `@${service.handle()}`,
    connected: h.connected,
    ...(h.lastPollAt !== undefined ? { lastEventAt: h.lastPollAt } : {}),
    backlog: h.backlog,
    ...(h.detail !== undefined ? { detail: h.detail } : {}),
  };
}

/** The owner's attention item while the month's X cap is reached (owner-only). */
export function xAttention(service: XService, ownerId: PersonId): ExtraAttention[] {
  const s = service.spend();
  if (!s.capped) return [];
  return [
    {
      id: 'budget:x_month',
      kind: 'budget',
      severity: 'warn',
      title: 'X reading stopped: monthly cap reached',
      detail: `${s.monthUsd.toFixed(2)} of ${s.capUsd.toFixed(2)} USD this month; raise x.monthly_usd_cap or wait for next month`,
      at: null,
      visibility: privateTo(ownerId),
    },
  ];
}
