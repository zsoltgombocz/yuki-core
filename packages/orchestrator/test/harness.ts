import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  unwrap,
  type Config,
  type Mode,
} from '@yuki/kernel';
import {
  createEventBus,
  createEventFactory,
  createInMemoryEventStore,
  type EventDraft,
} from '@yuki/events';
import {
  createJobRepository,
  createMemoryRepository,
  createPersonRepository,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
  type PersonSettings,
} from '@yuki/memory';
import {
  createOrchestrator,
  type OrchestratorDeps,
  type OrchestratorNotice,
  type RoomConfig,
  type Turn,
  type TurnOutcome,
} from '../src/index.js';

export const TZ = 'Europe/Budapest';
export const OWNER = { id: 'discord:1000000000000000001', name: 'Morgan' };
export const TAYLOR = { id: 'discord:222222222222222222', name: 'Taylor' };
export const STRANGER = { id: 'discord:999999999999999999', name: 'Idegen' };
export const dmLane = (p: { id: string }) => `discord:dm:${p.id.split(':')[1] ?? ''}`;
export const PUBLIC_CH = 'discord:ch:555';
export const VOICE_LANE = 'discord:voice:777';

type Running = {
  turn: Turn;
  finish: (o?: TurnOutcome) => void;
  startedAt: string;
  signal: AbortSignal;
};

/** A virtual-clock world around one orchestrator. */
export function world(
  opts: {
    /** UTC start; default 10:00 local. */
    start?: string;
    /** Runner finishes each turn after this many ms; undefined = manual. */
    runMs?: number;
    maxLanes?: number;
    mode?: Mode;
    outreach?: PersonSettings['outreach'];
    repliesStopped?: boolean;
    db?: ReturnType<typeof openDatabase>;
    /** Share the event store with an earlier world (restart simulation). */
    store?: ReturnType<typeof createInMemoryEventStore>;
    /** A time-bound activity per person: its end (epoch ms). */
    activityUntil?: (person: string, nowMs: number) => number | undefined;
    /** Make the public channel a group channel with these settings. */
    group?: Partial<RoomConfig>;
    /** A voice channel ({@link VOICE_LANE}) with these conversation settings. */
    voice?: Partial<RoomConfig>;
    /** Channel proactivity of the public channel (turns `group` on as addressed when not set). */
    proactive?: Partial<Config['discord']['channels'][number]['proactive']>;
    /** Stored messages a group room is rebuilt from (restart simulation). */
    roomHistory?: OrchestratorDeps['roomHistory'];
    /** Per-sense policies. */
    sources?: Config['orchestrator']['sources'];
    percepts?: OrchestratorDeps['percepts'];
    acts?: OrchestratorDeps['acts'];
    onSelfInitiatedRejected?: OrchestratorDeps['onSelfInitiatedRejected'];
    onTurnFinished?: OrchestratorDeps['onTurnFinished'];
  } = {},
) {
  const clock = createFakeClock(opts.start ?? '2026-12-11T09:00:00.000Z');
  const ids = createIdGenerator({ clock });
  const logger = createNullLogger();
  const db = opts.db ?? openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const persons = createPersonRepository(db, { clock });
  // The owner keeps the default (enabled); Taylor gets an explicit level.
  persons.ensure(OWNER.id, OWNER.name);
  persons.ensure(TAYLOR.id, TAYLOR.name);
  unwrap(persons.updateSettings(TAYLOR.id, { outreach: opts.outreach ?? 'enabled' }));
  const memories = createMemoryRepository(db, { clock, ids });
  const jobs = createJobRepository(db, { clock });
  const store = opts.store ?? createInMemoryEventStore();
  const bus = createEventBus({ store, logger });
  const events = createEventFactory({ clock, ids, timezone: TZ });
  const notices: OrchestratorNotice[] = [];
  const replies: { channel: string; text: string }[] = [];
  const started: Running[] = [];
  const finished: { turn: Turn; at: string }[] = [];
  let paused = false;

  const orchestrator = createOrchestrator({
    config: {
      timezone: TZ,
      owner: { person_id: OWNER.id, display_name: OWNER.name },
      discord: {
        dm: { allowed: 'allowlist', allowlist: ['222222222222222222'], redirect_lines: ['x'] },
        ...(opts.voice
          ? {
              voice: {
                enabled: true,
                channels: [{ id: '777', visibility: 'public' as const }],
                summoners: [],
                idle_leave_minutes: 10,
                listen_to: 'everyone_in_channel' as const,
                listen_allowlist: [],
                language: null,
                barge_in_ms: 300,
                end_of_turn_ms: 800,
                speaker_idle_seconds: 30,
                tts_sample_rate: 24000 as const,
                stt_sample_rate: 16000 as const,
                conversation: {
                  mode: 'addressed' as const,
                  aliases: [],
                  active_window_minutes: 15,
                  min_gap_seconds: 45,
                  max_turns_per_10min: 4,
                  lull_after_seconds: 120,
                  fairness_last_turns: 3,
                  ...opts.voice,
                },
              },
            }
          : {}),
        ...(opts.group || opts.proactive
          ? {
              channels: [
                {
                  id: PUBLIC_CH.split(':')[2] ?? '',
                  visibility: 'public' as const,
                  require_mention: true,
                  proactive: {
                    enabled: opts.proactive !== undefined,
                    after_silence_minutes: 120,
                    min_gap_minutes: 180,
                    max_per_day: 3,
                    probability: 1,
                    continuation_after_minutes: 45,
                    ...opts.proactive,
                  },
                  conversation: {
                    mode: opts.group ? ('group' as const) : ('addressed' as const),
                    aliases: [],
                    active_window_minutes: 15,
                    min_gap_seconds: 45,
                    max_turns_per_10min: 4,
                    lull_after_seconds: 120,
                    fairness_last_turns: 3,
                    ...opts.group,
                  },
                },
              ],
            }
          : {}),
      },
      orchestrator: {
        aggregation_window_ms: 4000,
        sources: opts.sources ?? {},
        typing_hold_ms: 10_000,
        typing_max_ms: 20_000,
        burst_max_ms: 60_000,
        supersede: true,
        lane_idle_close_minutes: 600,
        conversation_active_minutes: 15,
        quiet_hours: { start: '00:00', end: '06:00' },
        proactive_min_gap_minutes: 60,
        max_concurrent_lanes: opts.maxLanes ?? 3,
        default_mode: opts.mode ?? 'private',
        ttl_seconds: {
          discord_dm: null,
          discord_channel_mention: 1800,
          discord_channel: 300,
          twitch_chat: 60,
          twitch_chat_addressed: 180,
          voice_utterance: 10,
          enrichment: 120,
        },
      },
    },
    bus,
    names: ['Yuki'],
    clock,
    ids,
    logger,
    persons,
    memories,
    state: jobs,
    dmLaneFor: (id) => dmLane({ id }),
    ...(opts.activityUntil ? { activityUntil: opts.activityUntil } : {}),
    ...(opts.roomHistory ? { roomHistory: opts.roomHistory } : {}),
    ...(opts.percepts ? { percepts: opts.percepts } : {}),
    ...(opts.acts ? { acts: opts.acts } : {}),
    ...(opts.onSelfInitiatedRejected
      ? { onSelfInitiatedRejected: opts.onSelfInitiatedRejected }
      : {}),
    ...(opts.onTurnFinished ? { onTurnFinished: opts.onTurnFinished } : {}),
    reply: (channel, text) => replies.push({ channel, text }),
    notify: (n) => notices.push(n),
    repliesStopped: () => opts.repliesStopped === true,
    slowLoop: {
      pause: () => {
        paused = true;
      },
      resume: () => {
        paused = false;
      },
      paused: () => paused,
    },
    budgetReport: () => 'today: $0.42 (chat $0.40, utility $0.02)',
    runner: {
      run(turn, signal) {
        return new Promise<TurnOutcome>((resolve) => {
          let done = false;
          const r: Running = {
            turn,
            signal,
            startedAt: clock.now().toISOString(),
            finish: (o) => {
              if (done) return;
              done = true;
              finished.push({ turn, at: clock.now().toISOString() });
              resolve(o ?? { status: turn.respond ? 'replied' : 'context_only' });
            },
          };
          started.push(r);
          // Like the real runner: an aborted run ends without a reply.
          signal.addEventListener(
            'abort',
            () => {
              r.finish({ status: 'aborted' });
            },
            { once: true },
          );
          if (opts.runMs !== undefined)
            clock.setTimeout(() => {
              r.finish();
            }, opts.runMs);
        });
      },
    },
  });
  orchestrator.start();

  const publish = async (draft: EventDraft) => {
    const e = unwrap(bus.publish(events.make(draft)));
    await bus.drain();
    return e;
  };
  const dm = (from: { id: string; name: string }, text: string) =>
    publish({
      kind: 'message',
      source: 'discord_dm',
      channel: dmLane(from),
      person: from,
      text,
      addressed: true,
      visibility: privateTo(from.id),
    });
  const say = (
    from: { id: string; name: string },
    text: string,
    addressed: boolean,
    channel = PUBLIC_CH,
    replyTo?: string,
  ) =>
    publish({
      kind: 'message',
      source: 'discord_channel',
      channel,
      person: from,
      text,
      addressed,
      visibility: PUBLIC,
      ...(replyTo !== undefined ? { meta: { replyToPlatformMessageId: replyTo } } : {}),
    });
  /** A final voice transcript in the voice lane. */
  const speak = (from: { id: string; name: string }, text: string, addressed: boolean) =>
    publish({
      kind: 'message',
      source: 'discord_voice',
      channel: VOICE_LANE,
      person: from,
      text,
      addressed,
      visibility: PUBLIC,
    });
  const proactive = (meta: {
    person: string;
    reason: string;
    origin: 'self' | 'requested';
    requested_by?: string;
    late?: boolean;
    initiative?: boolean;
    draft?: string;
  }) =>
    publish({
      kind: 'proactive_request',
      source: 'internal',
      channel: 'internal:agent',
      addressed: false,
      visibility: privateTo(meta.person),
      meta,
    });

  /** Advance virtual time (ms) and let handlers settle. */
  const advance = async (ms: number) => {
    await clock.advanceAsync(ms);
    await bus.drain();
    await clock.advanceAsync(0);
  };
  /** Advance to a UTC instant. */
  const until = async (iso: string) => advance(Date.parse(iso) - clock.nowMs());
  const finishAll = async () => {
    for (const r of started) r.finish();
    await advance(0);
  };
  const status = (id: string) => store.get(id)?.status;
  const decisions = () =>
    notices.filter(
      (n): n is Extract<OrchestratorNotice, { type: 'proactive_decision' }> =>
        n.type === 'proactive_decision',
    );

  return {
    clock,
    db,
    bus,
    store,
    orchestrator,
    memories,
    persons,
    jobs,
    notices,
    replies,
    started,
    finished,
    publish,
    dm,
    say,
    speak,
    proactive,
    advance,
    until,
    finishAll,
    status,
    decisions,
    events,
  };
}
