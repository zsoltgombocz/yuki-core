import type { Clock, Config, IdGenerator, Logger, PersonId, Secrets } from '@yuki/kernel';
import type { Db, MindStore, ToolCallRepository } from '@yuki/memory';
import { inQuietHours, nextQuietEnd, parseQuietHours } from '@yuki/orchestrator';
import {
  createLastfmClient,
  createMusicMindAdapter,
  createMusicModule,
  createMusicSense,
  createMusicStore,
  type CapabilityModule,
  type MusicPresenceActivity,
  type MusicSense,
  type MusicSparkFn,
} from '@yuki/capabilities';

/** What {@link createMusic} needs from the daemon. */
export type MusicDeps = {
  db: Db;
  mind: MindStore;
  toolCalls: Pick<ToolCallRepository, 'record'>;
  clock: Clock;
  ids: IdGenerator;
  /** Her sparks (the slow loop's, once it exists). */
  spark: MusicSparkFn;
  /** The Last.fm HTTP client (tests pass a fake). */
  fetch?: typeof fetch;
  logger: Logger;
};

/** The music capability as the daemon wires it. */
export type Music = {
  module: CapabilityModule;
  /** The sense, when Last.fm is set up (key and user name). */
  sense: MusicSense | undefined;
  /**
   * The owner's Discord presence changed: a "listening" goes to the music
   * sense (the same track as the scrobble is one item, private to the owner).
   */
  noticePresence(personId: PersonId, activities: readonly MusicPresenceActivity[]): void;
  /**
   * What Discord presence keeps and shows of someone: the owner's "listening"
   * is taken out (the music sense has it, privately), so it never surfaces
   * publicly or in the public presence facts.
   */
  filterPresence<A extends MusicPresenceActivity>(
    personId: PersonId,
    activities: readonly A[],
  ): A[];
};

/**
 * The music capability (`music.enabled`): Last.fm calls recorded in
 * `tool_calls` as `lastfm:<method>` (free, but counted), the sense with the
 * orchestrator's quiet hours (no looks then), and the module (missing without
 * `LASTFM_API_KEY` or `music.lastfm_user`). Undefined when music is off.
 */
export function createMusic(config: Config, secrets: Secrets, deps: MusicDeps): Music | undefined {
  const cfg = config.music;
  if (!cfg.enabled) return undefined;
  const ownerId = config.owner.person_id;
  const tz = config.timezone;
  const key = secrets.lastfmApiKey;
  const user = cfg.lastfm_user ?? undefined;
  if (key === undefined || key === '' || user === undefined) {
    deps.logger.warn(
      { env: cfg.api_key_env, user_set: user !== undefined },
      'music is on but the Last.fm key or user name is not set: music stays missing',
    );
    return {
      module: createMusicModule({ ownerId, timezone: tz }),
      sense: undefined,
      noticePresence: () => undefined,
      filterPresence: (_p, a) => [...a],
    };
  }
  const client = createLastfmClient({
    apiKey: key,
    clock: deps.clock,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    record: (c) => {
      deps.toolCalls.record({
        ...(c.runId !== undefined ? { runId: c.runId } : {}),
        tool: `lastfm:${c.method}`,
        // Never the user name or the key: the method is all that is kept.
        argsRedacted: {},
        resultSummary: c.ok ? 'ok' : (c.code ?? 'failed'),
        ok: c.ok,
        durationMs: c.durationMs,
      });
    },
  });
  const store = createMusicStore(deps.db);
  const quiet = parseQuietHours(config.orchestrator.quiet_hours);
  const sense = createMusicSense({
    client,
    user,
    ownerId,
    mind: createMusicMindAdapter({ mind: deps.mind, ownerId, spark: deps.spark }),
    store,
    clock: deps.clock,
    timezone: tz,
    pollMs: cfg.poll_minutes * 60_000,
    idlePollMs: cfg.idle_poll_minutes * 60_000,
    keepDays: cfg.keep_days,
    quiet: () => {
      const now = deps.clock.now();
      return inQuietHours(quiet, now, tz)
        ? { quiet: true, untilMs: nextQuietEnd(quiet, now, tz).getTime() }
        : { quiet: false };
    },
    ids: deps.ids,
    logger: deps.logger,
  });
  return {
    module: createMusicModule({ ownerId, timezone: tz, client, user, sense, store }),
    sense,
    noticePresence(personId, activities) {
      if (personId === ownerId) sense.noticeDiscord(activities);
    },
    filterPresence(personId, activities) {
      return personId === ownerId
        ? activities.filter((a) => a.type !== 'listening')
        : [...activities];
    },
  };
}
