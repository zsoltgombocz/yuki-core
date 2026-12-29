import { z } from 'zod';
import {
  localDayKey,
  startOfNextLocalDay,
  toError,
  type ChannelId,
  type Clock,
  type Config,
  type EventId,
  type IdGenerator,
  type Logger,
  type Mode,
  type PersonId,
  type TimerHandle,
  dmAllowed,
} from '@yuki/kernel';
import type {
  Disposition,
  EventBus,
  EventStatus,
  OutreachMeta,
  PersonRef,
  YukiEvent,
} from '@yuki/events';
import {
  gate,
  lullDue,
  newRoom,
  noteMessage,
  noteTurn,
  participants,
  triggerOf,
  type RoomConfig,
  type RoomGate,
  type RoomState,
  type RoomTrigger,
} from './room.js';
import { effectiveOutreach, type MemoryRepository, type PersonRepository } from '@yuki/memory';
import {
  isCommandText,
  parseCommandText,
  parseOwnerCommand,
  type OwnerCommand,
} from './commands.js';
import { decideSelfInitiated, type ProactiveRule } from './proactive.js';
import { actFor, createReplyChannel } from './reply-stream.js';
import { perceptOf, perceptSourceOf, type ActAdapter, type PerceptBus } from './senses.js';
import { policyFor, type SourcePolicy } from './source-policy.js';
import { inQuietHours, nextQuietEnd, parseQuietHours } from './quiet-hours.js';
import {
  basePriority,
  priorityAt,
  ttlMs,
  type Turn,
  type TurnOutcome,
  type TurnRunner,
} from './turn.js';

/** Lane state. */
export type LaneState = 'idle' | 'running' | 'waiting';

/** Decisions and events for the activity log. */
export type OrchestratorNotice =
  | { type: 'ignored_not_allowed'; eventId: EventId; person: string }
  | { type: 'expired'; lane: ChannelId; eventIds: EventId[]; expiredToday: number }
  | {
      type: 'proactive_decision';
      person: PersonId;
      eventId: EventId;
      origin: 'self' | 'requested';
      rule: ProactiveRule;
      outcome: 'approved' | 'rejected';
      /** A heartbeat initiative: the activity log shows marked → request → decision. */
      initiative?: boolean;
      detail?: string;
      retryAt?: string;
    }
  | { type: 'enrichment_dropped'; eventId: EventId; reason: string }
  | { type: 'mode_changed'; from: Mode; to: Mode; via: 'discord' | 'cli' }
  | { type: 'owner_command'; command: string; via: 'discord' | 'cli'; ok: boolean }
  | { type: 'forgotten'; via: 'discord' | 'cli'; ids: string[] }
  | { type: 'turn_failed'; lane: ChannelId; error: string }
  | {
      /** More turns from one person in one sense than its rate allows: kept as context only. */
      type: 'rate_limited';
      lane: ChannelId;
      source: string;
      eventIds: EventId[];
    }
  | { type: 'interrupted'; lane: ChannelId; turn: string }
  | { type: 'lane_closed'; lane: ChannelId }
  | {
      /** A group channel: what started (or did not start) a room turn. Never the message text. */
      type: 'channel_initiative';
      lane: ChannelId;
      trigger: 'silence' | 'continuation';
      outcome: 'approved' | 'rejected';
      rule: 'ok' | 'quiet_hours' | 'quiet_mode' | 'conversation_active' | 'min_gap' | 'max_per_day';
    }
  | {
      type: 'room_decision';
      lane: ChannelId;
      trigger: RoomTrigger | 'none';
      gate: RoomGate | 'fairness' | 'held';
    };

/** Content-free lane activity from storage (survives restarts). */
export interface LaneActivitySource {
  lastActivity(lane: ChannelId): { lastUserMs: number | undefined; lastYukiMs: number | undefined };
}

/** Snapshot for `!status` and `yukictl status`. */
export type OrchestratorStatus = {
  mode: Mode;
  lanes: { lane: ChannelId; state: LaneState; queued: number }[];
  queued: number;
  running: number;
  pendingProactive: number;
  expiredToday: number;
};

/** Dependencies of {@link createOrchestrator}. */
export type OrchestratorDeps = {
  config: Pick<Config, 'timezone' | 'owner' | 'orchestrator'> & {
    discord: Pick<Config['discord'], 'dm'> & Partial<Pick<Config['discord'], 'channels' | 'voice'>>;
  };
  /** Her names in group channels (the persona name; channel aliases are added). */
  names?: readonly string[];
  bus: Pick<EventBus, 'subscribe' | 'settle'>;
  runner: TurnRunner;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  persons: Pick<PersonRepository, 'get'>;
  memories: Pick<MemoryRepository, 'write' | 'purge'>;
  /** Persistent orchestrator state (mode, proactive history): the `jobs` table. */
  state: {
    get(name: string): { state: unknown } | undefined;
    saveState(name: string, state: unknown): void;
  };
  /** DM lane of a person, e.g. `discord:dm:<id>`. */
  dmLaneFor: (person: PersonId) => ChannelId;
  /** Stored activity (messages table); merged with what the orchestrator saw itself. */
  activity?: LaneActivitySource;
  /**
   * The end (epoch ms) of a time-bound activity the person is doing now (an
   * activity thread: a movie, an exam), if any: self-initiated messages wait until then.
   */
  activityUntil?: (person: PersonId, nowMs: number) => number | undefined;
  /** Direct system replies (owner commands); never goes through the model. */
  reply: (channel: ChannelId, text: string) => void;
  notify: (n: OrchestratorNotice) => void;
  /** Budget `on_exceeded: stop` is in effect. */
  repliesStopped?: () => boolean;
  /** Every perception (message, presence, reaction) goes here too, normalized: the mind's input. */
  percepts?: Pick<PerceptBus, 'emit'>;
  /** Act adapters by lane prefix: a turn in a lane with one gets a streaming reply channel. */
  acts?: readonly ActAdapter[];
  /**
   * A self-initiated message the gates turned down (quiet hours, a running activity, an
   * active conversation, the minimum gap, quiet mode, an opted-out person). The orchestrator
   * keeps no timer for it: the caller (the mind's loop) hears why and when it could go.
   */
  onSelfInitiatedRejected?: (r: {
    eventId: EventId;
    person: PersonId;
    rule: ProactiveRule;
    /** When it could go; Infinity: not by waiting. */
    retryAtMs: number;
    outreach: readonly OutreachMeta[];
  }) => void;
  /** A turn finished (after its events were settled): delivered message, outcome. */
  onTurnFinished?: (turn: Turn, outcome: TurnOutcome) => void;
  /** Slow-loop control and reports for owner commands. */
  slowLoop?: { pause(): void; resume(): void; paused(): boolean };
  budgetReport?: () => string;
  /**
   * Stored messages of a group channel since an instant, oldest first: the room is
   * rebuilt from them after a restart (who was here, when she spoke), so the gates
   * and fairness do not start from nothing. Only who and when are kept; the text is
   * read once to tell a question to the room.
   */
  roomHistory?: (lane: ChannelId, sinceMs: number) => readonly RoomHistoryMessage[];
};

/** A stored group-channel message, as the room rebuild reads it. */
export type RoomHistoryMessage = {
  role: 'user' | 'yuki';
  personId: PersonId | null;
  ms: number;
  text: string;
};

/** The orchestrator. */
export interface Orchestrator {
  /** Subscribe to the bus. Call before `bus.replay()`. */
  start(): void;
  /** Stop timers and abort running turns. */
  stop(): void;
  /** Execute an owner command (yukictl path); returns the reply text. */
  command(cmd: OwnerCommand, via: 'discord' | 'cli'): string;
  status(): OrchestratorStatus;
  mode(): Mode;
  /**
   * A typing signal (Discord TYPING_START, or someone still speaking in a voice
   * channel): while the same person is typing in the lane, their open
   * aggregation (in a group room: the room's) stays open, up to `typing_max_ms`
   * from its first message. Without an open aggregation it does nothing.
   * `holdMs` replaces `typing_hold_ms` (a voice front refreshes a short hold
   * while the speech goes on).
   */
  typing(lane: ChannelId, person: PersonId, holdMs?: number): void;
  /**
   * Barge-in: cut off the reply being delivered in a lane (the person started
   * speaking). Only the part already delivered counts as said. False when no
   * reply is running there.
   */
  interrupt(lane: ChannelId): boolean;
  /**
   * Channel proactivity (every 15 minutes): for each channel that allows it,
   * a silent channel may get a message with its probability, and her
   * unanswered last message one follow-up. Code checks quiet hours, mode,
   * the active window, the minimum gap and the daily cap. Returns what it did.
   */
  checkChannels(random?: () => number): string;
}

const STATE_KEY = 'orchestrator';
const stateSchema = z.object({
  mode: z.enum(['private', 'stream', 'quiet']).optional(),
  lastSelf: z.record(z.string(), z.number()).default({}),
  /** Channels: her last self-initiated message, today's count, and the message a continuation followed. */
  channelSelf: z
    .record(
      z.string(),
      z.object({
        lastMs: z.number(),
        day: z.string(),
        count: z.number(),
        continuedMs: z.number().optional(),
      }),
    )
    .default({}),
  approvals: z.record(z.string(), z.object({ day: z.string(), count: z.number() })).default({}),
});
type PersistentState = z.infer<typeof stateSchema>;

type Lane = {
  id: ChannelId;
  queue: Turn[];
  running: Turn | undefined;
  abort: AbortController | undefined;
  /** Interrupts the running turn's reply channel (barge-in); the run itself goes on. */
  replyAbort: AbortController | undefined;
  /** Turns started in this lane (for enrichment "moved on"). */
  started: number;
  lastUserMs: number | undefined;
  lastYukiMs: number | undefined;
  lastTouchMs: number;
};

type Aggregation = {
  events: Extract<YukiEvent, { kind: 'message' }>[];
  /** The policy of the sense of its first message. */
  policy: SourcePolicy;
  timer: TimerHandle;
  /** When the first message arrived (clock ms). */
  startMs: number;
  /** When the latest message arrived (clock ms); the typing cap counts from it. */
  lastMs: number;
  /** When the timer fires (clock ms). */
  dueMs: number;
};

const MAX_ENRICHMENT_LAG = 3;

/** Create the {@link Orchestrator}. */
export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const { config, clock, logger } = deps;
  const tz = config.timezone;
  const oc = config.orchestrator;
  const quiet = parseQuietHours(oc.quiet_hours);
  const owner = config.owner.person_id;
  const allowed = {
    has: (personId: string): boolean => dmAllowed(config.discord.dm, owner, personId),
  };

  const loaded = stateSchema.safeParse(deps.state.get(STATE_KEY)?.state ?? {});
  const persistent: PersistentState = loaded.success
    ? loaded.data
    : { lastSelf: {}, approvals: {}, channelSelf: {} };
  let mode: Mode = persistent.mode ?? oc.default_mode;

  const lanes = new Map<ChannelId, Lane>();
  const aggregations = new Map<string, Aggregation>();
  // Group channels: the room is the unit of attention (one aggregation per channel).
  const textRooms = new Map<string, RoomConfig>(
    (config.discord.channels ?? []).flatMap((c) =>
      c.conversation.mode === 'group' ? [[`discord:ch:${c.id}`, c.conversation] as const] : [],
    ),
  );
  // A voice channel in group mode is a room too (lanes `discord:voice:<guild>:<channel>`).
  const voiceRoom = config.discord.voice?.conversation;
  const voiceRoomChannels = new Set(
    voiceRoom?.mode === 'group' ? (config.discord.voice?.channels ?? []).map((c) => c.id) : [],
  );
  /** The room settings of a group lane (a group text channel or a group voice channel), if it is one. */
  const roomCfgOf = (lane: string): RoomConfig | undefined => {
    const text = textRooms.get(lane);
    if (text) return text;
    const ch = /^discord:voice:\d+:(\d+)$/.exec(lane)?.[1];
    return ch !== undefined && voiceRoomChannels.has(ch) ? voiceRoom : undefined;
  };
  const groupCfg = {
    get: roomCfgOf,
    has: (lane: string): boolean => roomCfgOf(lane) !== undefined,
  };
  const rooms = new Map<string, RoomState>();
  const lullTimers = new Map<string, TimerHandle>();
  const lastSpeaker = new Map<string, PersonRef>();
  const roomOf = (lane: string): RoomState => {
    let r = rooms.get(lane);
    if (!r) {
      r = newRoom();
      rooms.set(lane, r);
      const cfg = groupCfg.get(lane);
      if (cfg && deps.roomHistory) rebuildRoom(r, lane, cfg);
    }
    return r;
  };
  /** Rebuild a room from stored messages (after a restart): who wrote, and her turns. */
  const rebuildRoom = (room: RoomState, lane: string, cfg: RoomConfig): void => {
    const nowMs = clock.nowMs();
    const keepMs = Math.max(cfg.active_window_minutes * 60_000, 10 * 60_000);
    let since: PersonId[] = [];
    try {
      for (const m of deps.roomHistory?.(lane, nowMs - keepMs) ?? []) {
        if (m.role === 'yuki') {
          // Whom it answered is not stored: the people who wrote since her previous turn.
          noteTurn(room, m.ms, since);
          since = [];
        } else if (m.personId !== null) {
          noteMessage(
            room,
            {
              person: m.personId,
              name: deps.persons.get(m.personId)?.displayName ?? m.personId,
              ms: m.ms,
              text: m.text,
              toSomeone: false,
            },
            cfg,
          );
          if (!since.includes(m.personId)) since.push(m.personId);
        }
      }
    } catch (e) {
      logger.warn({ err: toError(e), lane }, 'could not rebuild a room from stored messages');
    }
  };
  const namesFor = (cfg: RoomConfig): string[] => [...(deps.names ?? []), ...cfg.aliases];
  const actMap = new Map((deps.acts ?? []).map((a) => [a.target, a] as const));
  /** Answered turns per person and sense in the last minute (the sense's rate). */
  const recentTurns = new Map<string, number[]>();
  const expiryTimers = new Set<TimerHandle>();
  const turnOfEvent = new Map<EventId, { lane: ChannelId; seq: number; tsMs: number }>();
  const apologies = new Set<string>();
  let expired = { day: '', count: 0 };
  let unsubscribe: (() => void) | undefined;
  let stopped = false;

  const save = (): void => {
    deps.state.saveState(STATE_KEY, { ...persistent, mode });
  };
  const today = (): string => localDayKey(clock.now(), tz);
  const settle = (ids: readonly EventId[], status: EventStatus, reason?: string): void => {
    for (const id of ids) deps.bus.settle(id, status, reason);
  };

  const lane = (id: ChannelId): Lane => {
    let l = lanes.get(id);
    if (!l) {
      l = {
        id,
        queue: [],
        running: undefined,
        abort: undefined,
        replyAbort: undefined,
        started: 0,
        lastUserMs: undefined,
        lastYukiMs: undefined,
        lastTouchMs: clock.nowMs(),
      };
      lanes.set(id, l);
    }
    return l;
  };
  const laneState = (l: Lane): LaneState =>
    l.running ? 'running' : l.queue.length > 0 ? 'waiting' : 'idle';

  /** Last user and Yuki message times in a lane: own observations merged with storage. */
  const activityOf = (id: ChannelId): { user: number | undefined; yuki: number | undefined } => {
    const l = lanes.get(id);
    const stored = deps.activity?.lastActivity(id);
    const max = (a: number | undefined, b: number | undefined): number | undefined =>
      a === undefined ? b : b === undefined ? a : Math.max(a, b);
    return {
      user: max(l?.lastUserMs, stored?.lastUserMs),
      yuki: max(l?.lastYukiMs, stored?.lastYukiMs),
    };
  };

  // ---------------------------------------------------------------- intake

  const handle = (event: YukiEvent): Disposition | undefined => {
    switch (event.kind) {
      case 'message':
        return intakeMessage(event);
      case 'proactive_request':
        return intakeProactive(event);
      case 'enrichment_ready':
        return intakeEnrichment(event);
      case 'owner_command': {
        if (event.meta.via === 'discord' && event.person?.id !== owner) {
          deps.notify({
            type: 'ignored_not_allowed',
            eventId: event.id,
            person: event.person?.id ?? 'unknown',
          });
          return { status: 'ignored_not_allowed', reason: 'owner commands are owner-only' };
        }
        const parsed = parseOwnerCommand(event.meta.name, event.meta.args);
        const text = 'error' in parsed ? parsed.error : runCommand(parsed, event.meta.via);
        deps.reply(event.channel, text);
        return { status: 'done' };
      }
      case 'reaction':
      case 'presence': {
        const p = perceptOf(event);
        if (p) deps.percepts?.emit(p);
        return { status: 'done' };
      }
      case 'system':
      case 'expression_chosen':
        return { status: 'done' };
    }
  };

  const intakeMessage = (event: Extract<YukiEvent, { kind: 'message' }>): Disposition => {
    const isDm = event.source === 'discord_dm';
    if (isDm && !allowed.has(event.person.id)) {
      deps.notify({ type: 'ignored_not_allowed', eventId: event.id, person: event.person.id });
      logger.info(
        { event_id: event.id, person: event.person.id },
        'DM from a person who is not allowed',
      );
      return { status: 'ignored_not_allowed', reason: 'not allowed by discord.dm' };
    }
    if (isDm && event.person.id === owner && isCommandText(event.text ?? '')) {
      // Owner commands bypass the queue and never reach the model.
      const parsed = parseCommandText(event.text ?? '');
      const text = 'error' in parsed ? parsed.error : runCommand(parsed, 'discord');
      deps.reply(event.channel, text);
      return { status: 'done', reason: 'owner_command' };
    }
    const percept = perceptOf(event);
    if (percept) deps.percepts?.emit(percept);
    const policy = policyFor(oc, perceptSourceOf(event.source));
    const tsMs = Date.parse(event.ts);
    const l = lane(event.channel);
    l.lastUserMs = Math.max(l.lastUserMs ?? 0, tsMs);
    l.lastTouchMs = clock.nowMs();
    supersede(l, event.person.id);

    // Group channels: the room is one aggregation; code keeps who spoke, never the text.
    const room = groupCfg.get(event.channel);
    if (room) {
      noteMessage(
        roomOf(event.channel),
        {
          person: event.person.id,
          name: event.person.name,
          ms: tsMs,
          text: event.text ?? '',
          toSomeone: event.meta.replyToPlatformMessageId !== undefined && !event.addressed,
        },
        room,
      );
      lastSpeaker.set(event.channel, event.person);
      armLull(event.channel, room);
    }
    // Aggregation: same person (or, in a group channel, the room), same channel, sliding window.
    const key = room ? `${event.channel}\u0000room` : `${event.channel}\u0000${event.person.id}`;
    const agg = aggregations.get(key);
    if (agg) {
      agg.events.push(event);
      agg.lastMs = clock.nowMs();
      // A new message restarts the window, but never shortens a typing hold.
      armAggregation(key, agg, Math.max(agg.dueMs, clock.nowMs() + policy.aggregationWindowMs));
    } else {
      const nowMs = clock.nowMs();
      const fresh: Aggregation = {
        events: [event],
        policy,
        startMs: nowMs,
        lastMs: nowMs,
        dueMs: nowMs + policy.aggregationWindowMs,
        timer: clock.setTimeout(() => {
          closeAggregation(key);
        }, policy.aggregationWindowMs),
      };
      aggregations.set(key, fresh);
    }
    return { status: 'deferred' };
  };

  const armAggregation = (key: string, agg: Aggregation, dueMs: number): void => {
    clock.clearTimeout(agg.timer);
    agg.dueMs = dueMs;
    agg.timer = clock.setTimeout(
      () => {
        closeAggregation(key);
      },
      Math.max(0, dueMs - clock.nowMs()),
    );
  };

  /**
   * A burst that outlived its first turn: a new message from the
   * person whose message turn is running in this lane aborts that turn, unless
   * it already started delivering or the burst is older than `burst_max_ms`.
   * The aborted turn goes back to the head of the lane (see finishTurn) and the
   * new messages join it, so the burst gets one reply.
   */
  const supersede = (l: Lane, person: PersonId): void => {
    const t = l.running;
    if (
      !oc.supersede ||
      t?.kind !== 'message' ||
      t.person?.id !== person ||
      t.delivering === true ||
      t.superseded === true ||
      clock.nowMs() - t.tsMs > oc.burst_max_ms
    )
      return;
    t.superseded = true;
    l.abort?.abort(new Error('superseded by a newer message'));
    logger.info({ lane: l.id, turn: t.id }, 'turn superseded by a newer message');
  };

  const typing = (lane: ChannelId, person: PersonId, holdMs?: number): void => {
    // In a group room the whole room is one aggregation: anyone still typing (or speaking) holds it.
    const key = groupCfg.has(lane) ? `${lane}\u0000room` : `${lane}\u0000${person}`;
    const agg = aggregations.get(key);
    if (!agg) return;
    // The hold counts from the latest message; the whole burst is capped from its first.
    const due = Math.min(
      agg.lastMs + oc.typing_max_ms,
      agg.startMs + oc.burst_max_ms,
      clock.nowMs() + (holdMs ?? oc.typing_hold_ms),
    );
    if (due <= agg.dueMs) return;
    armAggregation(key, agg, due);
    logger.debug({ lane, person, hold_ms: due - clock.nowMs() }, 'aggregation held while typing');
  };

  /** A quiet spell in a busy room may get one turn from her. */
  const armLull = (lane: string, cfg: RoomConfig): void => {
    const old = lullTimers.get(lane);
    if (old) clock.clearTimeout(old);
    if (cfg.lull_after_seconds === 0) return;
    lullTimers.set(
      lane,
      clock.setTimeout(() => {
        lullTimers.delete(lane);
        const room = roomOf(lane);
        const person = lastSpeaker.get(lane);
        const last = room.messages.at(-1);
        if (!person || !last || !lullDue(room, clock.nowMs(), cfg)) return;
        room.lullAfterMs = last.ms;
        const g = gate(room, clock.nowMs(), cfg);
        deps.notify({ type: 'room_decision', lane: lane, trigger: 'lull', gate: g });
        if (g !== 'ok') return;
        const sense = roomSense.get(lane);
        const source = sense?.source ?? 'discord_channel';
        enqueue({
          id: deps.ids(),
          kind: 'message',
          lane: lane,
          source,
          person,
          addressed: false,
          visibility: visibilityOf.get(lane) ?? { kind: 'public' },
          text: '',
          attachments: [],
          eventIds: [],
          events: [],
          tsMs: clock.nowMs(),
          expiresAtMs: clock.nowMs() + 120_000,
          basePriority: basePriority(source, false),
          respond: true,
          ...(sense ? { policy: sense.policy } : {}),
          room: { trigger: 'lull', participants: participantRefs(lane, cfg), mixed: true },
        });
        pump();
      }, cfg.lull_after_seconds * 1000),
    );
  };
  const visibilityOf = new Map<string, Turn['visibility']>();
  /** The sense and its policy of a room's messages (a voice room streams its replies). */
  const roomSense = new Map<string, { source: Turn['source']; policy: SourcePolicy }>();
  const participantRefs = (lane: string, cfg: RoomConfig): PersonRef[] =>
    participants(roomOf(lane), clock.nowMs(), cfg).map((p) => ({ id: p.id, name: p.name }));

  const closeAggregation = (key: string): void => {
    const agg = aggregations.get(key);
    aggregations.delete(key);
    const first = agg?.events[0];
    if (!agg || !first) return;
    const roomCfg = groupCfg.get(first.channel);
    if (roomCfg) {
      closeRoom(agg, roomCfg);
      return;
    }
    const tsMs = Date.parse(first.ts);
    const addressed = agg.events.some((e) => e.addressed);
    const expiresAtMs = ((): number | null => {
      const t = ttlMs(oc.ttl_seconds, first.source, addressed);
      return t === null ? null : tsMs + t;
    })();
    const turn: Turn = {
      id: deps.ids(),
      kind: 'message',
      lane: first.channel,
      source: first.source,
      person: first.person,
      addressed,
      visibility: first.visibility,
      text: agg.events
        .map((e) => e.text ?? '')
        .filter((t) => t !== '')
        .join('\n'),
      attachments: agg.events.flatMap((e) => e.attachments),
      eventIds: agg.events.map((e) => e.id),
      events: agg.events,
      tsMs,
      expiresAtMs,
      basePriority: basePriority(first.source, addressed),
      // v1: unaddressed public messages are stored as context only.
      respond: first.source === 'discord_dm' || first.source === 'web_chat' || addressed,
      policy: agg.policy,
    };
    if (turn.respond && overRate(turn, agg.policy)) {
      turn.respond = false;
      deps.notify({
        type: 'rate_limited',
        lane: turn.lane,
        source: perceptSourceOf(first.source),
        eventIds: turn.eventIds,
      });
    }
    enqueue(turn);
  };

  /** One more answered turn of this person in this sense would exceed its rate per minute. */
  const overRate = (turn: Turn, policy: SourcePolicy): boolean => {
    if (policy.ratePerMinute === null || !turn.person) return false;
    const key = `${turn.source}\u0000${turn.person.id}`;
    const nowMs = clock.nowMs();
    const recent = (recentTurns.get(key) ?? []).filter((t) => nowMs - t < 60_000);
    if (recent.length >= policy.ratePerMinute) {
      recentTurns.set(key, recent);
      return true;
    }
    recent.push(nowMs);
    recentTurns.set(key, recent);
    return false;
  };

  /**
   * A group channel's batch: one room turn with every speaker's lines. Code
   * decides whether it may start: the trigger (mention or her name, a question
   * to the room, a topic, nothing for a favoured person's chatter), then the
   * gates (minimum gap, turns per 10 minutes). A gated mention waits for the
   * gap; anything else gated is kept as context only.
   */
  const closeRoom = (agg: Aggregation, cfg: RoomConfig): void => {
    const first = agg.events[0];
    const last = agg.events.at(-1);
    if (!first || !last) return;
    const lane = first.channel;
    visibilityOf.set(lane, first.visibility);
    roomSense.set(lane, { source: first.source, policy: agg.policy });
    const room = roomOf(lane);
    const nowMs = clock.nowMs();
    const { trigger, fairness } = triggerOf(
      room,
      agg.events.map((e) => ({
        person: e.person.id,
        text: e.text ?? '',
        addressed: e.addressed,
        toSomeone: e.meta.replyToPlatformMessageId !== undefined && !e.addressed,
      })),
      namesFor(cfg),
      nowMs,
      cfg,
    );
    const g =
      trigger === undefined ? 'ok' : gate(room, nowMs, cfg, { mention: trigger === 'mention' });
    const respond = trigger !== undefined && g === 'ok';
    const tsMs = Date.parse(first.ts);
    const turn: Turn = {
      id: deps.ids(),
      kind: 'message',
      lane,
      source: first.source,
      person: last.person,
      addressed: trigger === 'mention',
      visibility: first.visibility,
      text: agg.events
        .filter((e) => (e.text ?? '') !== '')
        .map((e) => `${e.person.name}: ${e.text ?? ''}`)
        .join('\n'),
      attachments: agg.events.flatMap((e) => e.attachments),
      eventIds: agg.events.map((e) => e.id),
      events: agg.events,
      tsMs,
      expiresAtMs: tsMs + (ttlMs(oc.ttl_seconds, first.source, trigger === 'mention') ?? 600_000),
      basePriority: basePriority(first.source, trigger === 'mention'),
      respond,
      // The room's sense decides how the reply goes out: spoken as it is written in a voice room.
      policy: agg.policy,
      ...(trigger !== undefined
        ? {
            room: {
              trigger,
              participants: participantRefs(lane, cfg),
              ...(fairness !== undefined ? { fairness } : {}),
              ...(new Set(agg.events.map((e) => e.person.id)).size > 1 ? { mixed: true } : {}),
            },
          }
        : {}),
    };
    if (trigger === 'mention' && g !== 'ok') {
      // A mention waits for the gap (within its time to live), the rest is not held.
      const last = room.turns.at(-1)?.ms ?? nowMs;
      const waitMs = Math.max(0, last + cfg.min_gap_seconds * 1000 - nowMs);
      deps.notify({ type: 'room_decision', lane, trigger, gate: 'held' });
      clock.setTimeout(() => {
        turn.respond = gate(roomOf(lane), clock.nowMs(), cfg, { mention: true }) === 'ok';
        enqueue(turn);
        pump();
      }, waitMs);
      return;
    }
    deps.notify({
      type: 'room_decision',
      lane,
      trigger: trigger ?? 'none',
      gate: trigger === undefined && fairness !== undefined ? 'fairness' : g,
    });
    enqueue(turn);
  };

  /** Put a turn in its lane; a waiting message turn of the same person absorbs it. */
  const enqueue = (turn: Turn): void => {
    const l = lane(turn.lane);
    // The latest waiting message turn of the same person (a superseded turn may sit at the head).
    // A room turn joins a waiting room turn; any other message turn one of the same person.
    const tail =
      turn.kind !== 'message'
        ? undefined
        : groupCfg.has(turn.lane)
          ? l.queue.findLast((t) => t.kind === 'message' && t.room !== undefined)
          : l.queue.findLast((t) => t.kind === 'message' && t.person?.id === turn.person?.id);
    if (tail) {
      // A room turn that now holds lines of another person has no single author.
      if (tail.room && tail.person?.id !== turn.person?.id) tail.room.mixed = true;
      tail.text = [tail.text, turn.text].filter((t) => t !== '').join('\n');
      tail.attachments.push(...turn.attachments);
      tail.eventIds.push(...turn.eventIds);
      tail.events.push(...turn.events);
      tail.addressed ||= turn.addressed;
      tail.respond ||= turn.respond;
      tail.basePriority = Math.max(tail.basePriority, turn.basePriority);
      // The merged turn lives as long as its newest part.
      tail.expiresAtMs =
        tail.expiresAtMs === null || turn.expiresAtMs === null
          ? null
          : Math.max(tail.expiresAtMs, turn.expiresAtMs);
    } else {
      l.queue.push(turn);
    }
    if (turn.expiresAtMs !== null) {
      const h = clock.setTimeout(
        () => {
          expiryTimers.delete(h);
          pump();
        },
        Math.max(0, turn.expiresAtMs - clock.nowMs()),
      );
      expiryTimers.add(h);
    }
    pump();
  };

  // ------------------------------------------------------------- proactive

  const intakeProactive = (
    event: Extract<YukiEvent, { kind: 'proactive_request' }>,
  ): Disposition => {
    const m = event.meta;
    if (m.origin === 'requested') {
      if (m.requested_by !== m.person) {
        decision(
          event,
          'requested_by_mismatch',
          'rejected',
          `requested_by ${m.requested_by ?? '-'} is not the recipient`,
        );
        return { status: 'dropped', reason: 'requested_by_mismatch' };
      }
      decision(event, 'approved_requested', 'approved');
      enqueueProactive(m.person, [event], 'requested');
      return { status: 'deferred' };
    }
    evaluateSelf(event);
    return { status: 'deferred' };
  };

  const decision = (
    event: Extract<YukiEvent, { kind: 'proactive_request' }>,
    rule: ProactiveRule,
    outcome: Extract<OrchestratorNotice, { type: 'proactive_decision' }>['outcome'],
    detail?: string,
    retryAtMs?: number,
  ): void => {
    const n: OrchestratorNotice = {
      type: 'proactive_decision',
      person: event.meta.person,
      eventId: event.id,
      origin: event.meta.origin,
      rule,
      outcome,
      ...(event.meta.initiative === true ? { initiative: true } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(retryAtMs !== undefined && Number.isFinite(retryAtMs)
        ? { retryAt: new Date(retryAtMs).toISOString() }
        : {}),
    };
    logger.info(n, 'proactive decision');
    deps.notify(n);
  };

  /**
   * The gates of a self-initiated request, checked once: it goes now or it is
   * turned down with the rule and when it could go. Nothing waits on a timer
   * here; the caller hears the rejection and decides again later.
   */
  const evaluateSelf = (event: Extract<YukiEvent, { kind: 'proactive_request' }>): void => {
    const person = event.meta.person;
    const reject = (rule: ProactiveRule, detail: string, retryAtMs: number): void => {
      decision(event, rule, 'rejected', detail, retryAtMs);
      settle([event.id], 'dropped', rule);
      deps.onSelfInitiatedRejected?.({
        eventId: event.id,
        person,
        rule,
        retryAtMs,
        outreach: event.meta.outreach ? [event.meta.outreach] : [],
      });
    };
    if (stopped) return;
    const now = clock.now();
    const nowMs = now.getTime();
    const settings = deps.persons.get(person)?.settings;
    const outreach = effectiveOutreach(settings, person, owner);
    if (outreach === 'disabled') {
      reject('outreach_disabled', 'person does not want self-initiated messages', Infinity);
      return;
    }
    if (inQuietHours(quiet, now, tz)) {
      reject('quiet_hours', 'quiet hours', nextQuietEnd(quiet, now, tz).getTime());
      return;
    }
    // Work they asked for is welcome while they talk with her or are busy: it is a message
    // they read when they like. Held back, it bounced for hours while she kept retrying.
    const handover = event.meta.outreach?.kind === 'deliver';
    // They are in the middle of something they told her about: it waits until it ends.
    const busyUntil = handover ? undefined : deps.activityUntil?.(person, nowMs);
    if (busyUntil !== undefined && busyUntil > nowMs) {
      reject('activity_running', 'they are doing something until then', busyUntil);
      return;
    }
    const act = activityOf(deps.dmLaneFor(person));
    const day = today();
    const approvals = persistent.approvals[person];
    const lastActivity =
      act.user === undefined
        ? act.yuki
        : act.yuki === undefined
          ? act.user
          : Math.max(act.user, act.yuki);
    const d = decideSelfInitiated({
      nowMs,
      inQuietHours: false,
      quietMode: mode === 'quiet',
      lastLaneActivityMs: handover ? undefined : lastActivity,
      lastSelfMs: persistent.lastSelf[person],
      outreach,
      approvalsToday: approvals?.day === day ? approvals.count : 0,
      conversationActiveMs: oc.conversation_active_minutes * 60_000,
      minGapMs: oc.proactive_min_gap_minutes * 60_000,
      quietEndMs: nextQuietEnd(quiet, now, tz).getTime(),
      nextDayMs: startOfNextLocalDay(now, tz).getTime(),
    });
    if (d.decision === 'approve') {
      decision(event, 'approved', 'approved');
      persistent.lastSelf[person] = nowMs;
      persistent.approvals[person] = {
        day,
        count: (approvals?.day === day ? approvals.count : 0) + 1,
      };
      save();
      enqueueProactive(person, [event], 'self');
      return;
    }
    reject(d.rule, d.decision === 'defer' ? 'quiet hours' : d.detail, d.retryAtMs);
  };

  const enqueueProactive = (
    person: PersonId,
    events: Extract<YukiEvent, { kind: 'proactive_request' }>[],
    origin: 'self' | 'requested',
  ): void => {
    const first = events[0];
    if (!first) return;
    const rec = deps.persons.get(person);
    const requestedBy = first.meta.requested_by;
    enqueue({
      id: deps.ids(),
      kind: 'proactive',
      lane: deps.dmLaneFor(person),
      source: 'internal',
      person: { id: person, name: rec?.displayName ?? person },
      addressed: false,
      visibility: first.visibility,
      text: events.map((e) => e.meta.reason).join('\n'),
      attachments: [],
      eventIds: events.map((e) => e.id),
      events,
      tsMs: clock.nowMs(),
      expiresAtMs: null,
      basePriority: basePriority('internal', false),
      respond: true,
      proactive: {
        origin,
        reasons: events.map((e) => e.meta.reason),
        drafts: events.flatMap((e) => (e.meta.draft !== undefined ? [e.meta.draft] : [])),
        ...(requestedBy !== undefined ? { requestedBy } : {}),
        reminderIds: events.flatMap((e) =>
          e.meta.reminder_id !== undefined ? [e.meta.reminder_id] : [],
        ),
        late: events.some((e) => e.meta.late === true),
        outreach: events.flatMap((e) => (e.meta.outreach !== undefined ? [e.meta.outreach] : [])),
      },
    });
  };

  // ------------------------------------------------------------ enrichment

  const intakeEnrichment = (
    event: Extract<YukiEvent, { kind: 'enrichment_ready' }>,
  ): Disposition => {
    const origin = turnOfEvent.get(event.causation);
    const ttl = oc.ttl_seconds.enrichment;
    const drop = (reason: string): Disposition => {
      deps.notify({ type: 'enrichment_dropped', eventId: event.id, reason });
      logger.info({ event_id: event.id, reason }, 'enrichment dropped');
      return { status: 'expired', reason };
    };
    if (!origin) return drop('unknown causation');
    if (ttl !== null && clock.nowMs() > origin.tsMs + ttl * 1000) return drop('ttl passed');
    const l = lane(origin.lane);
    if (l.started - origin.seq > MAX_ENRICHMENT_LAG) return drop('lane moved on');
    enqueue({
      id: deps.ids(),
      kind: 'enrichment',
      lane: origin.lane,
      source: 'internal',
      addressed: false,
      visibility: event.visibility,
      text: event.meta.summary,
      attachments: [],
      eventIds: [event.id],
      events: [event],
      tsMs: origin.tsMs,
      expiresAtMs: ttl === null ? null : origin.tsMs + ttl * 1000,
      basePriority: basePriority('internal', false),
      respond: true,
      enrichment: { causation: event.causation, summary: event.meta.summary },
    });
    return { status: 'deferred' };
  };

  // ------------------------------------------------------------- scheduler

  /** Quiet mode: only the owner's DM work proceeds; everything else waits. */
  const mayStart = (turn: Turn): boolean => {
    // A message turn waits while the same person is still writing in that lane.
    if (
      turn.kind === 'message' &&
      turn.person &&
      aggregations.has(`${turn.lane}\u0000${turn.person.id}`)
    )
      return false;
    if (mode !== 'quiet') return true;
    return (
      turn.person?.id === owner &&
      (turn.source === 'discord_dm' || turn.source === 'web_chat' || turn.kind !== 'message')
    );
  };

  const dropExpired = (nowMs: number): void => {
    for (const l of lanes.values()) {
      const live: Turn[] = [];
      for (const t of l.queue) {
        if (t.expiresAtMs !== null && nowMs >= t.expiresAtMs) {
          const day = today();
          expired = { day, count: (expired.day === day ? expired.count : 0) + 1 };
          settle(t.eventIds, 'expired');
          deps.notify({
            type: 'expired',
            lane: l.id,
            eventIds: t.eventIds,
            expiredToday: expired.count,
          });
          logger.info({ lane: l.id, events: t.eventIds.length }, 'turn expired');
        } else {
          live.push(t);
        }
      }
      l.queue = live;
    }
  };

  const closeIdleLanes = (nowMs: number): void => {
    const idleMs = oc.lane_idle_close_minutes * 60_000;
    for (const l of lanes.values()) {
      if (!l.running && l.queue.length === 0 && nowMs - l.lastTouchMs >= idleMs) {
        lanes.delete(l.id);
        deps.notify({ type: 'lane_closed', lane: l.id });
      }
    }
  };

  const pump = (): void => {
    if (stopped) return;
    const nowMs = clock.nowMs();
    dropExpired(nowMs);
    closeIdleLanes(nowMs);
    let running = [...lanes.values()].filter((l) => l.running).length;
    while (running < oc.max_concurrent_lanes) {
      let best: { l: Lane; p: number } | undefined;
      for (const l of lanes.values()) {
        const head = l.queue[0];
        if (l.running || !head || !mayStart(head)) continue;
        const p = priorityAt(head, nowMs);
        if (!best || p > best.p) best = { l, p };
      }
      if (!best) break;
      startTurn(best.l);
      running++;
    }
  };

  const startTurn = (l: Lane): void => {
    const turn = l.queue.shift();
    if (!turn) return;
    l.started++;
    for (const id of turn.eventIds)
      turnOfEvent.set(id, { lane: l.id, seq: l.started, tsMs: turn.tsMs });
    pruneTurnIndex();
    if (turn.respond && deps.repliesStopped?.() === true) {
      const key = `${today()}|${l.id}`;
      turn.respond = false;
      if (!apologies.has(key)) {
        apologies.add(key);
        turn.budgetApology = true;
      }
    }
    // A self-initiated message is checked once more at send: a conversation may have started.
    // Work they asked for still goes (see evaluateSelf).
    if (
      turn.kind === 'proactive' &&
      turn.proactive?.origin === 'self' &&
      turn.person &&
      !turn.events.some(
        (e) => e.kind === 'proactive_request' && e.meta.outreach?.kind === 'deliver',
      )
    ) {
      const act = activityOf(l.id);
      const nowMs = clock.nowMs();
      const activeMs = oc.conversation_active_minutes * 60_000;
      if (act.user !== undefined && nowMs - act.user < activeMs) {
        for (const e of turn.events)
          if (e.kind === 'proactive_request') {
            decision(
              e,
              'conversation_active',
              'rejected',
              'a conversation started',
              act.user + activeMs,
            );
            deps.onSelfInitiatedRejected?.({
              eventId: e.id,
              person: turn.person.id,
              rule: 'conversation_active',
              retryAtMs: act.user + activeMs,
              outreach: e.meta.outreach ? [e.meta.outreach] : [],
            });
          }
        settle(turn.eventIds, 'dropped', 'conversation_active');
        pump();
        return;
      }
    }
    const ac = new AbortController();
    const replyAbort = new AbortController();
    const act = actFor(actMap, l.id);
    if (act) turn.reply = createReplyChannel(act, l.id, replyAbort.signal);
    l.running = turn;
    l.abort = ac;
    l.replyAbort = replyAbort;
    l.lastTouchMs = clock.nowMs();
    logger.info(
      {
        lane: l.id,
        turn: turn.id,
        kind: turn.kind,
        events: turn.eventIds.length,
        respond: turn.respond,
      },
      'turn started',
    );
    deps.runner
      .run(turn, ac.signal)
      .catch((e: unknown): TurnOutcome => ({ status: 'failed', error: toError(e).message }))
      .then((outcome) => {
        finishTurn(l, turn, outcome);
      })
      .catch((e: unknown) => {
        logger.error({ err: toError(e), lane: l.id }, 'finishing a turn failed');
      });
  };

  const finishTurn = (l: Lane, turn: Turn, result: TurnOutcome): void => {
    const outcome: TurnOutcome =
      turn.delivered && result.messageId === undefined
        ? { ...result, messageId: turn.delivered.messageId, deliveredText: turn.delivered.text }
        : result;
    l.running = undefined;
    l.abort = undefined;
    l.replyAbort = undefined;
    l.lastTouchMs = clock.nowMs();
    if (turn.superseded === true && outcome.status !== 'replied') {
      // Back to the head of the lane; the newer messages join it when their aggregation closes.
      turn.superseded = false;
      turn.delivering = false;
      l.queue.unshift(turn);
      logger.info({ lane: l.id, turn: turn.id }, 'superseded turn waits for the rest of the burst');
      pump();
      return;
    }
    if (outcome.status === 'replied') {
      l.lastYukiMs = clock.nowMs();
      // In a group channel her turn is recorded with whom it answered (for gates and fairness).
      if (turn.room)
        noteTurn(
          roomOf(l.id),
          clock.nowMs(),
          turn.events.map((e) => e.person?.id ?? '').filter((p) => p !== ''),
        );
    }
    if (outcome.status === 'aborted') {
      // Shutdown: the run was cut off; not a failure worth an alert.
      settle(turn.eventIds, 'failed', 'aborted');
    } else if (outcome.status === 'failed') {
      settle(turn.eventIds, 'failed', outcome.error);
      deps.notify({ type: 'turn_failed', lane: l.id, error: outcome.error ?? 'unknown' });
    } else {
      settle(turn.eventIds, 'done', outcome.status);
    }
    logger.info({ lane: l.id, turn: turn.id, outcome: outcome.status }, 'turn finished');
    try {
      deps.onTurnFinished?.(turn, outcome);
    } catch (e) {
      logger.warn({ err: toError(e), lane: l.id }, 'turn finished hook failed');
    }
    pump();
  };

  const pruneTurnIndex = (): void => {
    const ttl = (oc.ttl_seconds.enrichment ?? 3600) * 1000;
    if (turnOfEvent.size < 500) return;
    const cutoff = clock.nowMs() - 2 * ttl;
    for (const [id, v] of turnOfEvent) if (v.tsMs < cutoff) turnOfEvent.delete(id);
  };

  // -------------------------------------------------------------- commands

  const status = (): OrchestratorStatus => {
    const ls = [...lanes.values()].map((l) => ({
      lane: l.id,
      state: laneState(l),
      queued: l.queue.length,
    }));
    return {
      mode,
      lanes: ls,
      queued: ls.reduce((n, l) => n + l.queued, 0),
      running: ls.filter((l) => l.state === 'running').length,
      // Self-initiated requests never wait here any more: the mind's loop holds them.
      pendingProactive: 0,
      expiredToday: expired.day === today() ? expired.count : 0,
    };
  };

  const runCommand = (cmd: OwnerCommand, via: 'discord' | 'cli'): string => {
    let text: string;
    let okFlag = true;
    switch (cmd.name) {
      case 'mode': {
        const from = mode;
        mode = cmd.mode;
        save();
        if (from !== mode) deps.notify({ type: 'mode_changed', from, to: mode, via });
        text = `mode: ${mode}`;
        pump();
        break;
      }
      case 'status': {
        const s = status();
        const laneText =
          s.lanes.length === 0
            ? 'none'
            : s.lanes.map((l) => `${l.lane} ${l.state} (${String(l.queued)})`).join(', ');
        text =
          `mode: ${s.mode} · lanes: ${laneText} · queued: ${String(s.queued)} · ` +
          `pending proactive: ${String(s.pendingProactive)} · expired today: ${String(s.expiredToday)}` +
          (deps.slowLoop ? ` · slow loop: ${deps.slowLoop.paused() ? 'paused' : 'running'}` : '') +
          (deps.budgetReport ? `\n${deps.budgetReport()}` : '');
        break;
      }
      case 'pause':
      case 'resume':
        if (deps.slowLoop) {
          if (cmd.name === 'pause') deps.slowLoop.pause();
          else deps.slowLoop.resume();
          text = `slow loop ${cmd.name === 'pause' ? 'paused' : 'resumed'}`;
        } else {
          text = 'slow loop is not running';
          okFlag = false;
        }
        break;
      case 'budget':
        text = deps.budgetReport ? deps.budgetReport() : 'no budget data';
        break;
      case 'forget': {
        // Same as the forget tool for the owner: purged for good, ids only in the activity log.
        const purged = deps.memories.purge([cmd.memoryId]);
        okFlag = purged.length > 0;
        if (okFlag) deps.notify({ type: 'forgotten', via, ids: purged });
        text = okFlag ? `forgot ${cmd.memoryId} for good` : `no memory ${cmd.memoryId}`;
        break;
      }
    }
    deps.notify({ type: 'owner_command', command: cmd.name, via, ok: okFlag });
    logger.info({ command: cmd.name, via, ok: okFlag }, 'owner command');
    return text;
  };

  return {
    start() {
      stopped = false;
      unsubscribe = deps.bus.subscribe('orchestrator', (event) => handle(event), { replay: true });
    },
    stop() {
      stopped = true;
      unsubscribe?.();
      for (const a of aggregations.values()) clock.clearTimeout(a.timer);
      for (const t of lullTimers.values()) clock.clearTimeout(t);
      lullTimers.clear();
      for (const t of expiryTimers) clock.clearTimeout(t);
      aggregations.clear();
      expiryTimers.clear();
      for (const l of lanes.values()) l.abort?.abort(new Error('shutdown'));
    },
    command: runCommand,
    interrupt(laneId) {
      const l = lanes.get(laneId);
      if (!l?.running || !l.replyAbort || l.replyAbort.signal.aborted) return false;
      l.replyAbort.abort(new Error('interrupted'));
      deps.notify({ type: 'interrupted', lane: laneId, turn: l.running.id });
      logger.info({ lane: laneId, turn: l.running.id }, 'reply interrupted');
      return true;
    },
    status,
    mode: () => mode,
    typing,
    checkChannels(random = Math.random) {
      const nowMs = clock.nowMs();
      const day = localDayKey(clock.now(), tz);
      const done: string[] = [];
      for (const c of config.discord.channels ?? []) {
        const p = c.proactive;
        if (!p.enabled) continue;
        const lane = `discord:ch:${c.id}`;
        const act = activityOf(lane);
        const lastAny = Math.max(act.user ?? -1, act.yuki ?? -1);
        const self = persistent.channelSelf[lane];
        // Her unanswered last message gets one follow-up; a silent channel a message, by chance.
        const trigger: 'silence' | 'continuation' | undefined =
          p.continuation_after_minutes !== null &&
          act.yuki !== undefined &&
          act.yuki > (act.user ?? -1) &&
          nowMs - act.yuki >= p.continuation_after_minutes * 60_000 &&
          self?.continuedMs !== act.yuki
            ? 'continuation'
            : (lastAny < 0 || nowMs - lastAny >= p.after_silence_minutes * 60_000) &&
                random() < p.probability
              ? 'silence'
              : undefined;
        if (!trigger) continue;
        const count = self?.day === day ? self.count : 0;
        const rule:
          'ok' | 'quiet_hours' | 'quiet_mode' | 'conversation_active' | 'min_gap' | 'max_per_day' =
          inQuietHours(quiet, clock.now(), tz)
            ? 'quiet_hours'
            : mode === 'quiet'
              ? 'quiet_mode'
              : act.user !== undefined && nowMs - act.user < oc.conversation_active_minutes * 60_000
                ? 'conversation_active'
                : self && nowMs - self.lastMs < p.min_gap_minutes * 60_000
                  ? 'min_gap'
                  : count >= p.max_per_day
                    ? 'max_per_day'
                    : 'ok';
        deps.notify({
          type: 'channel_initiative',
          lane,
          trigger,
          outcome: rule === 'ok' ? 'approved' : 'rejected',
          rule,
        });
        if (rule !== 'ok') continue;
        persistent.channelSelf[lane] = {
          lastMs: nowMs,
          day,
          count: count + 1,
          ...(trigger === 'continuation' && act.yuki !== undefined
            ? { continuedMs: act.yuki }
            : self?.continuedMs !== undefined
              ? { continuedMs: self.continuedMs }
              : {}),
        };
        save();
        const visibility: Turn['visibility'] =
          c.visibility === 'public'
            ? { kind: 'public' }
            : { kind: 'private', audience: c.audience ?? [] };
        const cfg = groupCfg.get(lane);
        enqueue({
          id: deps.ids(),
          kind: 'message',
          lane,
          source: 'discord_channel',
          person: lastSpeaker.get(lane) ?? { id: owner, name: config.owner.display_name },
          addressed: false,
          visibility,
          text: '',
          attachments: [],
          eventIds: [],
          events: [],
          tsMs: nowMs,
          expiresAtMs: nowMs + 15 * 60_000,
          basePriority: basePriority('discord_channel', false),
          respond: true,
          room: { trigger, participants: cfg ? participantRefs(lane, cfg) : [], mixed: true },
        });
        done.push(`${trigger} ${c.id}`);
      }
      if (done.length > 0) pump();
      return done.length > 0 ? done.join(', ') : 'nothing';
    },
  };
}
