import type { Visibility } from '@yuki/events';
import {
  toError,
  type Clock,
  type Config,
  type IdGenerator,
  type Logger,
  type PersonId,
  type TimerHandle,
} from '@yuki/kernel';
import { canSee, createTaint, joinTaint, privateTo, type Percept } from '@yuki/memory';
import { z } from 'zod';
import {
  ACTION_KINDS,
  actionNodeIds,
  mindActionSchema,
  type MindAction,
  type MindActionKind,
} from './actions.js';
import type { TurnDigest } from './digest.js';
import { gateAction, type GateContext, type GateVerdict } from './gates.js';
import { ongoingUntil, type LoopMind } from './mind-port.js';
import { createStimulusQueue, type StimulusStorage } from './queue.js';
import type { MindStep, StepContext } from './step.js';
import type { QueuedStimulus, Stimulus } from './types.js';

/** What an executor did with an accepted action. */
export type ActOutcome =
  | {
      ok: true;
      /** Short code for the logs (`queued`, `sent`). */
      code: string;
      /**
       * The event id of an outgoing message request (deliver, reach_out, ask_owner):
       * its fate at send comes back through {@link CognitiveLoop.turnFinished} or
       * {@link CognitiveLoop.rejectedAtSend}.
       */
      eventId?: string;
      /**
       * A delivery that only offers the work (a short line, the rest on request):
       * on send the work is marked offered, not delivered.
       */
      offer?: boolean;
    }
  | { ok: false; code: string };

/** Runs one accepted action (the daemon wires them to the runner, the outreach, the jobs). */
export type ActExecutor = (action: MindAction, stimulus: QueuedStimulus) => Promise<ActOutcome>;

/** One action of a step, as logged: ids and codes only. */
export type StepActionLog = {
  kind: string;
  nodeIds: string[];
  personId?: string;
  outcome: 'accepted' | 'rejected';
  code: string;
};

/** One step, as logged and kept for the monitor: stimulus → actions → accepted/rejected. */
export type StepLog = {
  at: string;
  stimulus: {
    id: string;
    key: string;
    kind: string;
    priority: number;
    depth: number;
    count: number;
  };
  outcome: 'decided' | 'step_failed' | 'chain_stopped';
  code?: string;
  workingSet: { id: string; score: number }[];
  actions: StepActionLog[];
  /** Decision steps run so far this local day, this one included. */
  stepsToday: number;
};

/**
 * The persistent step record (the monitor's step log): one per step, with each
 * action's fields (kinds, ids and numbers only, no free text), whether code accepted
 * it, the refusal reason and what happened when it ran.
 */
export type StepRecorder = (step: {
  stimulus: {
    key: string;
    kind: string;
    priority: number;
    dueAt: string;
    nodeId?: string;
    personId?: string;
  };
  thought?: string;
  workingSet: { items: { id: string; score: number }[]; leftOut: { id: string; score: number }[] };
  actions: {
    action: { kind: string } & Record<string, unknown>;
    accepted: boolean;
    reason?: string;
    outcome?: string;
  }[];
  durationMs: number;
  visibility: Visibility;
}) => void;

/** A stimulus as the monitor shows it (a code-written summary, never model text). */
export type StimulusMonitorView = {
  key: string;
  kind: string;
  priority: number;
  dueAt: string;
  nodeId?: string;
  personId?: string;
  summary: string;
  audience: Visibility;
};

/** Activity log notices of the loop (codes and ids only). */
export type LoopNotice =
  | ({ type: 'mind_step' } & StepLog)
  | { type: 'mind_stimulus_evicted'; key: string; kind: string }
  | { type: 'mind_stimulus_invalid' }
  | {
      type: 'mind_digest';
      lane: string;
      situations: number;
      commitments: number;
      code?: string;
      /** A failed digest that will be tried again later. */
      retry?: boolean;
    }
  /** A rejected action that is not tried again (a person who takes no messages, quiet mode, a compartment that may not reach them). */
  | { type: 'mind_not_retried'; kind: string; reason: string }
  /** Situations whose time is over were ended or closed (counts only). */
  | { type: 'mind_situations_expired'; ended: number; closed: number }
  /** A stimulus that failed every retry and was let go: the owner should know. */
  | { type: 'mind_gave_up'; key: string; kind: string; node?: string; code: string };

/** Dependencies of {@link createCognitiveLoop}. */
export type CognitiveLoopDeps = {
  config: Config['loop'];
  ownerId: PersonId;
  mind: LoopMind;
  step: MindStep;
  /** The turn digest (absent: conversations are not digested). */
  digest?: TurnDigest;
  /** Mind percepts are recorded here (the store's `perceive`), if given. */
  perceive?: (p: Percept) => void;
  /** Where the queue and the loop's own state are kept (the `jobs` table). */
  storage: StimulusStorage;
  /** The courtesy and safety readings the gates need. */
  gates: Pick<
    GateContext,
    'quietUntil' | 'conversationUntil' | 'outreachAllowed' | 'budgetStopped' | 'webNextMs' | 'media'
  > & {
    /** A time-bound activity known outside the mind (old activity threads); the mind's situations count too. */
    busyUntil?: GateContext['busyUntil'];
    /**
     * The orchestrator is in quiet mode (self-initiated messages are refused at send
     * without a retry time): an outgoing message is not even requested then.
     */
    quietMode?: () => boolean;
  };
  /**
   * The owner's say over her initiative now: paused (her steps wait, until the end
   * when one is set), quiet (no message of her own is requested). Replies never wait.
   */
  initiative?: (nowMs: number) => { paused: boolean; quiet: boolean; untilMs: number | null };
  /** The local day of an instant (`YYYY-MM-DD`), for the daily step count (default: UTC). */
  dayKey?: (ms: number) => string;
  /** A stimulus was given up after its retries (the daemon marks the node for the owner's attention). */
  onGiveUp?: (g: {
    key: string;
    kind: string;
    nodeId?: string;
    code: string;
    audience: Visibility;
  }) => void;
  executors: Partial<Record<MindActionKind, ActExecutor>>;
  /** The persistent step log (absent: steps are only logged and kept in memory). */
  recordStep?: StepRecorder;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  notify: (n: LoopNotice) => void;
};

/** The loop as the daemon, the monitor and the tests use it. */
export interface CognitiveLoop {
  /** Load and start: arms the timer for the earliest waiting stimulus (and a wake). */
  start(): void;
  stop(): void;
  /**
   * Add a stimulus; the loop runs it when due. `depth` carries a chain on (a job's
   * result after the step that started it), so endless work chains stop too.
   */
  enqueue(s: Stimulus, depth?: number): void;
  /**
   * Something in her mind wants her soon: a new promise, a promise an answer opened
   * again, a new question for the owner. One stimulus for it, due now (coalesced per
   * node), so work she can do starts early instead of at its due time.
   */
  attend(n: {
    nodeId: string;
    why: 'new_commitment' | 'resumed' | 'new_ask';
    audience: Visibility;
    personId?: PersonId;
    /** A short title for the step (shown only to the step, in the node's compartment). */
    title?: string;
  }): void;
  /** A percept from the bus: recorded in the mind; a conversation's pause starts its digest timer. */
  perceive(p: Percept): void;
  /** Her side of a conversation moved (a reply went out): the pause counts from now. */
  noteActivity(a: { lane: string; personId: PersonId; audience: Visibility }): void;
  /** A turn finished; a delivery it carried is marked delivered in the mind. */
  turnFinished(t: {
    eventIds: readonly string[];
    status: string;
    messageId?: string;
    /** How many pictures went with her message. */
    pictures?: number;
  }): void;
  /** An outgoing message the orchestrator turned down at send: it comes back as a rejected action. */
  rejectedAtSend(r: { eventId: string; rule: string; retryAtMs: number }): void;
  /**
   * A background job started for a step: kept (across restarts) until it ends.
   * Call the returned function once with its outcome; every end, a failure, an
   * expiry or a job a restart lost, comes back as one `job_result` stimulus.
   */
  trackJob(j: {
    key: string;
    kind: string;
    audience: Visibility;
    nodeId?: string;
    depth: number;
  }): (outcome: string, error?: boolean) => void;
  /** Run every due stimulus now (tests, and the timer). */
  pump(): Promise<void>;
  /** Waiting stimuli and the next wake (for the monitor). */
  status(): {
    queue: QueuedStimulus[];
    nextDueAt: string | null;
    running: boolean;
    /** Decision steps of the current local day, and stimuli held back for the night. */
    today: { day: string; steps: number; deferred: number };
  };
  /** The latest steps, newest last. */
  steps(): StepLog[];
  /** The queue as the monitor reads it. */
  pending(): StimulusMonitorView[];
  /** The stimulus being worked on now. */
  running(): { key: string; kind: string; startedAt: string; nodeId?: string } | undefined;
  /** Her next wake. */
  nextWake(): { at: string; why: string } | undefined;
}

const STATE_JOB = 'mind_loop';
const MINUTE_MS = 60_000;
/**
 * Refusals that will not change by waiting: the action is not tried again. A
 * reach-out from a compartment that may not reach the person stays refused
 * (the stimulus keeps its label), so retrying it would only bring the same
 * refusal back.
 */
const NEVER_RETRY: ReadonlySet<string> = new Set([
  'outreach_disabled',
  'quiet_mode',
  'wrong_compartment',
  // The person answers when they are back: their message starts a step of its own.
  'already_unanswered',
  'away_unanswered',
  // Put to the owner as a question instead (its answer brings the promise back).
  'stale_commitment',
  'repeated_refusal',
]);
/**
 * Refusals that will not change by waiting: the same action on the same target
 * proposed again soon after is refused at once as `repeated_refusal`.
 */
const PERMANENT: ReadonlySet<string> = new Set([
  'wrong_type',
  'unknown_node',
  'already_delivered',
  'already_offered',
  'already_asked',
  'closed',
  'not_open',
  'wrong_compartment',
  'stale_commitment',
]);
/** How long a refusal is remembered (shown to the next steps, and for repeats). */
const REFUSAL_MEMORY_MS = 24 * 60 * 60_000;
const REFUSALS_KEEP = 50;
/** Refusals shown to one step. */
const REFUSALS_SHOWN = 8;
/** An unanswered message of hers is remembered this long at most. */
const UNANSWERED_TTL_MS = 7 * 24 * 60 * 60_000;
/** Situation upkeep runs at most this often (before a step). */
const UPKEEP_EVERY_MS = 10 * 60_000;
/** Kinds that send a message to someone. */
const OUTBOUND: ReadonlySet<string> = new Set(['deliver', 'reach_out', 'ask_owner']);
/** Her own kinds of action: what her own time is for. */
const OWN_KINDS = ['research', 'habit', 'project_step', 'draw', 'write'] as const;
/** The wake reason of her own time. */
export const OWN_TIME = 'own_time';
/** What an own-time wake may do: her own things, setting a wake, or resting. */
const OWN_TIME_KINDS: ReadonlySet<string> = new Set([...OWN_KINDS, 'rest', 'wake_at']);
/** Attempts of a failed step before it is given up. */
const STEP_TRIES = 3;
/** A pause without an end is looked at again this often. */
const PAUSED_RECHECK_MS = 15 * MINUTE_MS;
/** An outgoing request whose fate never came back is forgotten after this long. */
const OUTBOUND_TTL_MS = 24 * 60 * MINUTE_MS;
const STEPS_KEEP = 200;
const MINUTE = 60_000;

const stateSchema = z.object({
  lastAccepted: z.record(z.string(), z.number()).default({}),
  /** Outgoing message requests by event id: the action and the step's compartment and depth. */
  outbound: z
    .record(
      z.string(),
      z.object({
        action: z.unknown(),
        audience: z.unknown(),
        depth: z.number().int().nonnegative(),
        /** When it was requested (an entry with no fate after a day is dropped). */
        atMs: z.number().optional(),
        /** A delivery that only offers the work. */
        offer: z.boolean().optional(),
      }),
    )
    .default({}),
  /** Background jobs started for a step and not yet ended: key → what to report. */
  jobs: z
    .record(
      z.string(),
      z.object({
        kind: z.string(),
        audience: z.unknown(),
        nodeId: z.string().optional(),
        depth: z.number().int().nonnegative(),
        startedMs: z.number(),
      }),
    )
    .default({}),
  /** Decision steps of one local day (and stimuli the night held back), for the monitor and the logs. */
  today: z
    .object({ day: z.string(), steps: z.number(), deferred: z.number() })
    .default({ day: '', steps: 0, deferred: 0 }),
  /** She asked to move her wake later: wakes before this instant wait for it. */
  wakeNotBefore: z.number().optional(),
  /** Conversations waiting for their digest: lane → when it last moved and since when. */
  digests: z
    .record(
      z.string(),
      z.object({
        personId: z.string(),
        audience: z.unknown(),
        sinceMs: z.number(),
        lastMs: z.number(),
        /** Failed attempts so far (a failed digest is tried again later). */
        retries: z.number().int().nonnegative().optional(),
        /** When the failed digest is tried again. */
        retryAtMs: z.number().optional(),
      }),
    )
    .default({}),
  /** Per lane, the last message a digest read: the next one starts after it (never twice). */
  digested: z.record(z.string(), z.object({ lastId: z.string(), lastMs: z.number() })).default({}),
  /**
   * Per person, the messages she wrote first (sent) that they have not answered:
   * the kind, the node ids it was about, the step's compartment. Cleared when they write.
   */
  unanswered: z
    .record(
      z.string(),
      z.array(
        z.object({
          atMs: z.number(),
          kind: z.string(),
          ids: z.array(z.string()),
          audience: z.unknown(),
        }),
      ),
    )
    .default({}),
  /** Per person, when they last wrote (an away situation from before it is over). */
  lastHeard: z.record(z.string(), z.number()).default({}),
  /** Actions refused lately: kind, target (person and node ids), code, when, compartment. */
  refusals: z
    .array(
      z.object({
        kind: z.string(),
        target: z.array(z.string()),
        code: z.string(),
        atMs: z.number(),
        audience: z.unknown(),
      }),
    )
    .default([]),
});
type LoopState = z.infer<typeof stateSchema>;

const visibilitySchema = z.union([
  z.object({ kind: z.literal('public') }),
  z.object({ kind: z.literal('private'), audience: z.array(z.string()).min(1) }),
]);
const asVisibility = (v: unknown): Visibility | undefined => {
  const p = visibilitySchema.safeParse(v);
  return p.success ? p.data : undefined;
};

/**
 * The one cognitive loop. Every stimulus (a conversation digested, a job
 * done, a deadline, a wake she set herself, a rejected action) gets one
 * {@link MindStep}; code validates and gates each action it returns, runs the
 * accepted ones and sends every rejected one back as a `rejected_action`
 * stimulus with its reason, so nothing is dropped silently. Rejections chain
 * at most `chain_depth_max` deep; coalescing by key keeps storms to one step.
 * There is no cron: the timer is armed for the earliest due stimulus, and a
 * wake (`wake_at`, clamped, or the idle default) keeps her looking.
 */
export function createCognitiveLoop(deps: CognitiveLoopDeps): CognitiveLoop {
  const { config: cfg, clock, logger } = deps;
  const queue = createStimulusQueue({
    storage: deps.storage,
    clock,
    ids: deps.ids,
    max: cfg.queue_max,
    onInvalid: () => {
      logger.warn('a stored stimulus no longer validates: left out');
      deps.notify({ type: 'mind_stimulus_invalid' });
    },
  });
  const loaded = stateSchema.safeParse(deps.storage.get(STATE_JOB)?.state ?? {});
  const state: LoopState = loaded.success ? loaded.data : stateSchema.parse({});
  const dayKey = deps.dayKey ?? ((ms: number) => new Date(ms).toISOString().slice(0, 10));
  /** Today's counters (a new local day starts at zero). */
  const today = (nowMs: number): LoopState['today'] => {
    const day = dayKey(nowMs);
    if (state.today.day !== day) state.today = { day, steps: 0, deferred: 0 };
    return state.today;
  };
  /** Quiet hours with the night slowdown on: the end of quiet hours, else undefined. */
  const nightUntil = (nowMs: number): number | undefined =>
    cfg.night_slowdown ? deps.gates.quietUntil(nowMs) : undefined;
  /** What may run at night: the owner's stimuli and urgent deadlines. */
  const runsAtNight = (s: QueuedStimulus): boolean =>
    s.kind === 'owner' || s.priority === 0 || (s.kind === 'deadline' && s.priority <= 1);
  const save = (): void => {
    deps.storage.saveState(STATE_JOB, state);
  };
  const steps: StepLog[] = [];
  let timer: TimerHandle | undefined;
  const digestTimers = new Map<string, TimerHandle>();
  let running = false;
  let current: { key: string; kind: string; startedAt: string; nodeId?: string } | undefined;
  let stopped = true;
  const isStopped = (): boolean => stopped;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const ownerAudience = privateTo(deps.ownerId);

  const add = (s: Stimulus, depth = 0): void => {
    const r = queue.enqueue(s, depth);
    if (r.evicted) {
      logger.warn(
        { key: r.evicted.key, kind: r.evicted.kind, priority: r.evicted.priority },
        'stimulus queue full: the least urgent stimulus was let go',
      );
      deps.notify({ type: 'mind_stimulus_evicted', key: r.evicted.key, kind: r.evicted.kind });
    }
    logger.debug({ key: s.key, kind: s.kind, coalesced: r.coalesced }, 'stimulus queued');
    arm();
  };

  /** Arm the one timer for the earliest due stimulus. */
  const arm = (): void => {
    if (stopped) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    const next = queue.nextDueMs();
    if (next === undefined) return;
    timer = clock.setTimeout(
      () => {
        timer = undefined;
        void pump();
      },
      Math.max(0, next - clock.nowMs()),
    );
  };

  /** Keep a wake waiting: with nothing due within the idle time, she wakes then. */
  const ensureWake = (): void => {
    const nowMs = clock.nowMs();
    const idle = cfg.idle_wake_minutes * MINUTE;
    const next = queue.nextDueMs();
    if (next !== undefined && next - nowMs <= idle) return;
    // At night the idle wake waits for the morning (and for a later wake she asked for).
    const due = Math.max(nowMs + idle, nightUntil(nowMs) ?? 0, state.wakeNotBefore ?? 0);
    if (next !== undefined && next <= due) return;
    add({
      key: 'wake',
      kind: 'wake',
      priority: 3,
      dueAt: iso(due),
      audience: ownerAudience,
      payload: { why: 'idle' },
    });
  };

  /** When she last did something of her own (a habit, research, a project, a drawing or text). */
  const lastOwnMs = (): number => Math.max(0, ...OWN_KINDS.map((k) => state.lastAccepted[k] ?? 0));

  /**
   * Keep her own time coming: after `own_time_hours` without anything of her own, a wake
   * that is hers alone (work for others and messages wait; see the gate in the step). On a
   * day full of promises her curiosities and habits otherwise never got a turn.
   */
  const ensureOwnTime = (): void => {
    const hours = cfg.own_time_hours;
    if (hours <= 0) return;
    const nowMs = clock.nowMs();
    if (queue.list().some((q) => q.key === 'own_time')) return;
    const last = lastOwnMs();
    const due = Math.max(
      last > 0 ? last + hours * 60 * MINUTE : nowMs + hours * 60 * MINUTE,
      nowMs,
      nightUntil(nowMs) ?? 0,
    );
    add({
      key: 'own_time',
      kind: 'wake',
      priority: 3,
      dueAt: iso(due),
      audience: ownerAudience,
      payload: { why: OWN_TIME },
    });
  };

  const busyUntil = (person: PersonId, nowMs: number): number | undefined => {
    let end = deps.gates.busyUntil?.(person, nowMs);
    for (const n of deps.mind.personNow(person, privateTo(person), nowMs).situations) {
      const e = ongoingUntil(n, nowMs);
      if (e !== undefined && (end === undefined || e > end)) end = e;
    }
    return end;
  };

  /** The person and node ids an action names (its target, for repeats and the step's list). */
  const targetOf = (action: MindAction | { kind: string }): string[] => {
    const parsed = mindActionSchema.safeParse(action);
    if (!parsed.success) return [];
    const a = parsed.data as MindAction;
    return [...('personId' in a ? [a.personId] : []), ...actionNodeIds(a)];
  };
  const sameTarget = (a: string[], b: string[]): boolean =>
    a.length === b.length && a.every((x, i) => x === b[i]);

  const rememberRefusal = (
    action: MindAction | { kind: string },
    code: string,
    audience: Visibility,
    nowMs: number,
  ): void => {
    state.refusals = [
      ...state.refusals.filter((r) => nowMs - r.atMs <= REFUSAL_MEMORY_MS),
      {
        kind: action.kind,
        target: targetOf(action),
        code: code.slice(0, 60),
        atMs: nowMs,
        audience,
      },
    ].slice(-REFUSALS_KEEP);
  };

  /** The same action on the same target refused lately for a reason that cannot change. */
  const refusedBefore = (a: MindAction, nowMs: number): string | undefined => {
    const target = targetOf(a);
    return state.refusals.find(
      (r) =>
        r.kind === a.kind &&
        PERMANENT.has(r.code) &&
        nowMs - r.atMs <= REFUSAL_MEMORY_MS &&
        sameTarget(r.target, target),
    )?.code;
  };

  /**
   * A stale promise (old, nobody confirmed it lately) is not worked on silently:
   * it goes to the owner as a question ("still wanted, or should I let it go?")
   * that blocks it; the answer brings it back, confirmed. Only when the owner may
   * see it (the question carries its label joined with the owner's).
   */
  const askAboutStale = (nodeId: string, audience: Visibility, nowMs: number): void => {
    const n = deps.mind.get(nodeId, audience);
    if (n?.type !== 'commitment') return;
    const label = joinTaint(n.visibility, ownerAudience);
    if (!label.ok) {
      logger.info({ node: n.id }, 'stale promise the owner may not see: left as it is');
      return;
    }
    // Blocking it moves it to waiting with the question's label: only when that keeps its own.
    const keeps = JSON.stringify(label.value) === JSON.stringify(n.visibility);
    const days = Math.max(1, Math.round((nowMs - Date.parse(n.createdAt)) / (24 * 60 * MINUTE)));
    const question = `Do you still want this, or should I let it go? I promised it on ${dayKey(Date.parse(n.createdAt))}: ${(n.body || n.title).slice(0, 300)}`;
    const r = deps.mind.ask(
      {
        personId: deps.ownerId,
        question,
        why: `it is ${String(days)} days old and nobody has brought it up since`,
        ...(keeps ? { blocks: n.id } : {}),
      },
      createTaint(label.value),
    );
    if (!r.ok) {
      logger.warn({ code: r.error.code, node: n.id }, 'question about a stale promise not kept');
      return;
    }
    if (!r.value.existing)
      attend({
        nodeId: r.value.id,
        why: 'new_ask',
        audience: label.value,
        personId: deps.ownerId,
        title: 'is an old promise still wanted?',
      });
  };

  /** The person is asleep or away: quiet hours, or an away situation that began after they last wrote. */
  const away = (person: PersonId, nowMs: number): boolean => {
    if (deps.gates.quietUntil(nowMs) !== undefined) return true;
    const heard = state.lastHeard[person];
    return deps.mind
      .personNow(person, privateTo(person), nowMs)
      .situations.some(
        (n) =>
          n.data.away === true &&
          (n.status === 'ongoing' || n.status === 'upcoming') &&
          (n.endsAt === undefined || n.endsAt === null || Date.parse(n.endsAt) > nowMs) &&
          (heard === undefined || Date.parse(n.createdAt) > heard),
      );
  };

  /** Her unanswered messages to a person (older than a week are forgotten). */
  const unansweredOf = (person: PersonId, nowMs: number): LoopState['unanswered'][string] =>
    (state.unanswered[person] ?? []).filter((u) => nowMs - u.atMs <= UNANSWERED_TTL_MS);

  /** What the loop knows for one step beyond the mind, as the stimulus's compartment may see it. */
  const stepContext = (s: QueuedStimulus, nowMs: number): StepContext => {
    const seen = (v: unknown): boolean => {
      const vis = asVisibility(v);
      return vis !== undefined && canSee(vis, s.audience);
    };
    const refusals = state.refusals
      .filter((r) => nowMs - r.atMs <= REFUSAL_MEMORY_MS && seen(r.audience))
      .slice(-REFUSALS_SHOWN)
      .map((r) => ({ kind: r.kind, target: r.target, code: r.code, atMs: r.atMs }));
    const unanswered = Object.keys(state.unanswered).flatMap((personId) =>
      unansweredOf(personId, nowMs)
        .filter((u) => seen(u.audience))
        .map((u) => ({ personId, kind: u.kind, ids: u.ids, atMs: u.atMs })),
    );
    return {
      ...(refusals.length > 0 ? { refusals } : {}),
      ...(unanswered.length > 0 ? { unanswered } : {}),
    };
  };

  let lastUpkeepMs: number | undefined;
  /** Situations whose time is over end or close (at most every ten minutes, before a step). */
  const upkeep = (nowMs: number): void => {
    if (lastUpkeepMs !== undefined && nowMs - lastUpkeepMs < UPKEEP_EVERY_MS) return;
    lastUpkeepMs = nowMs;
    try {
      const r = deps.mind.expireSituations(nowMs, { staleHours: cfg.situation_stale_hours });
      if (r.ended.length + r.closed.length > 0) {
        logger.info({ ended: r.ended.length, closed: r.closed.length }, 'situations expired');
        deps.notify({
          type: 'mind_situations_expired',
          ended: r.ended.length,
          closed: r.closed.length,
        });
      }
    } catch (e) {
      logger.warn({ err: toError(e) }, 'situation upkeep failed');
    }
  };

  const reject = (
    action: MindAction | { kind: string },
    s: QueuedStimulus,
    code: string,
    retryAtMs: number | undefined,
    detail?: string,
  ): void => {
    const target =
      'personId' in action && typeof action.personId === 'string'
        ? action.personId
        : 'nodeId' in action && typeof action.nodeId === 'string'
          ? action.nodeId
          : 'askId' in action && typeof action.askId === 'string'
            ? action.askId
            : 'none';
    const nowMs = clock.nowMs();
    rememberRefusal(action, code, s.audience, nowMs);
    if (code === 'stale_commitment' && 'nodeId' in action && typeof action.nodeId === 'string')
      askAboutStale(action.nodeId, s.audience, nowMs);
    // Never again (a person who takes no messages, quiet mode, the wrong compartment): logged once, not re-queued.
    if (retryAtMs === Number.POSITIVE_INFINITY || NEVER_RETRY.has(code)) {
      logger.info({ kind: action.kind, reason: code, target }, 'rejected action not retried');
      deps.notify({ type: 'mind_not_retried', kind: action.kind, reason: code });
      return;
    }
    // Without a time it may run again, it waits at least the backoff (no storm of re-runs).
    const due =
      retryAtMs !== undefined && Number.isFinite(retryAtMs)
        ? Math.max(nowMs, retryAtMs)
        : nowMs + cfg.reject_backoff_minutes * MINUTE;
    add(
      {
        key: `rejected:${action.kind}:${target}`,
        kind: 'rejected_action',
        priority: 2,
        dueAt: iso(due),
        audience: s.audience,
        ...('personId' in action && typeof action.personId === 'string'
          ? { personId: action.personId }
          : {}),
        ...('nodeId' in action && typeof action.nodeId === 'string'
          ? { nodeId: action.nodeId }
          : {}),
        payload: {
          action,
          reason: code,
          ...(detail !== undefined ? { detail } : {}),
          ...(retryAtMs !== undefined && Number.isFinite(retryAtMs)
            ? { retryAt: iso(retryAtMs) }
            : {}),
        },
      },
      s.depth + 1,
    );
  };

  /** The fields of an action safe to keep: kinds, ids and numbers (no free text). */
  const actionFields = (a: unknown): { kind: string } & Record<string, unknown> => {
    const o = typeof a === 'object' && a !== null ? (a as Record<string, unknown>) : {};
    const kind = typeof o.kind === 'string' ? o.kind.slice(0, 40) : 'unknown';
    const out: { kind: string } & Record<string, unknown> = { kind };
    for (const k of ['personId', 'nodeId', 'askId', 'nodeIds', 'minutes', 'replace'] as const)
      if (o[k] !== undefined) out[k] = o[k];
    return out;
  };
  const persist = (
    s: QueuedStimulus,
    startedMs: number,
    d: { thought?: string; workingSet: StepLog['workingSet']; leftOut: StepLog['workingSet'] },
    rows: { raw: unknown; accepted: boolean; reason?: string; outcome?: string }[],
  ): void => {
    if (!deps.recordStep) return;
    try {
      deps.recordStep({
        stimulus: {
          key: s.key,
          kind: s.kind,
          priority: s.priority,
          dueAt: s.dueAt,
          ...(s.nodeId !== undefined ? { nodeId: s.nodeId } : {}),
          ...(s.personId !== undefined ? { personId: s.personId } : {}),
        },
        ...(d.thought !== undefined ? { thought: d.thought } : {}),
        workingSet: { items: d.workingSet, leftOut: d.leftOut },
        actions: rows.map((r) => ({
          action: actionFields(r.raw),
          accepted: r.accepted,
          ...(r.reason !== undefined ? { reason: r.reason } : {}),
          ...(r.outcome !== undefined ? { outcome: r.outcome } : {}),
        })),
        durationMs: clock.nowMs() - startedMs,
        visibility: s.audience,
      });
    } catch (e) {
      logger.warn({ err: toError(e) }, 'step not recorded');
    }
  };

  const record = (entry: Omit<StepLog, 'stepsToday'>): void => {
    const log: StepLog = { ...entry, stepsToday: today(clock.nowMs()).steps };
    steps.push(log);
    if (steps.length > STEPS_KEEP) steps.splice(0, steps.length - STEPS_KEEP);
    logger.info(
      {
        stimulus: log.stimulus,
        outcome: log.outcome,
        ...(log.code !== undefined ? { code: log.code } : {}),
        actions: log.actions,
        working_set: log.workingSet.length,
        steps_today: log.stepsToday,
      },
      'mind step',
    );
    deps.notify({ type: 'mind_step', ...log });
  };

  /**
   * Put the stimulus being handled back for later (in place: it leaves the
   * in-flight state, so the `done` after the step does not drop it, and a crash
   * never leaves two copies). Falls back to a fresh enqueue when it is not in flight.
   */
  const requeue = (s: QueuedStimulus, atMs: number, payload: Record<string, unknown>): void => {
    if (queue.defer(s.id, iso(atMs), payload)) {
      arm();
      return;
    }
    add(
      {
        key: s.key,
        kind: s.kind,
        priority: s.priority,
        dueAt: iso(atMs),
        audience: s.audience,
        ...(s.nodeId !== undefined ? { nodeId: s.nodeId } : {}),
        ...(s.personId !== undefined ? { personId: s.personId } : {}),
        payload,
      },
      s.depth,
    );
  };

  /** Put a stimulus back for later without a step (the night, a wake she moved later). */
  const defer = (s: QueuedStimulus, atMs: number, why: string): void => {
    today(clock.nowMs()).deferred++;
    save();
    logger.debug({ key: s.key, kind: s.kind, why, until: iso(atMs) }, 'stimulus held back');
    requeue(s, atMs, s.payload);
  };

  /** A stimulus that failed every try: let go, but never silently (the owner hears of it). */
  const giveUp = (s: QueuedStimulus, code: string): void => {
    logger.warn(
      { key: s.key, kind: s.kind, node: s.nodeId, code },
      'stimulus given up after retries',
    );
    deps.notify({
      type: 'mind_gave_up',
      key: s.key,
      kind: s.kind,
      ...(s.nodeId !== undefined ? { node: s.nodeId } : {}),
      code,
    });
    try {
      deps.onGiveUp?.({
        key: s.key,
        kind: s.kind,
        ...(s.nodeId !== undefined ? { nodeId: s.nodeId } : {}),
        code,
        audience: s.audience,
      });
    } catch (e) {
      logger.warn({ err: toError(e) }, 'give-up not marked');
    }
  };

  /** Outgoing requests whose fate never came back (a lost event) are forgotten after a day. */
  const expireOutbound = (nowMs: number): void => {
    let changed = false;
    for (const [id, o] of Object.entries(state.outbound))
      if (nowMs - (o.atMs ?? 0) > OUTBOUND_TTL_MS) {
        Reflect.deleteProperty(state.outbound, id);
        changed = true;
        logger.info({ event_id: id }, 'outgoing request without a fate forgotten');
      }
    if (changed) save();
  };

  /** A tracked job ended: one `job_result` for it. */
  const jobEnded = (key: string, outcome: string, error: boolean): void => {
    const j = state.jobs[key];
    if (!j) return;
    Reflect.deleteProperty(state.jobs, key);
    save();
    add(
      {
        key: `job:${key}`,
        kind: 'job_result',
        priority: 2,
        dueAt: iso(clock.nowMs()),
        audience: asVisibility(j.audience) ?? ownerAudience,
        ...(j.nodeId !== undefined ? { nodeId: j.nodeId } : {}),
        payload: { job: j.kind, outcome: outcome.slice(0, 200), ...(error ? { error: true } : {}) },
      },
      j.depth + 1,
    );
  };

  const handle = async (s: QueuedStimulus): Promise<void> => {
    const nowMs = clock.nowMs();
    expireOutbound(nowMs);
    // The night: only the owner's stimuli and urgent deadlines run; the rest waits for the morning.
    const night = nightUntil(nowMs);
    if (night !== undefined && night > nowMs && !runsAtNight(s)) {
      defer(s, night, 'night');
      return;
    }
    // Her initiative paused by the owner: everything but the owner's stimuli waits for the end.
    const owner = deps.initiative?.(nowMs);
    if (owner?.paused === true && s.kind !== 'owner') {
      defer(s, owner.untilMs ?? nowMs + PAUSED_RECHECK_MS, 'paused');
      return;
    }
    // Her own time came while she had just done something of her own: the next one is set later.
    if (s.payload.why === OWN_TIME && nowMs - lastOwnMs() < cfg.own_time_hours * 60 * MINUTE)
      return;
    if (s.kind === 'wake' && s.payload.why !== OWN_TIME && state.wakeNotBefore !== undefined) {
      if (nowMs < state.wakeNotBefore) {
        defer(s, state.wakeNotBefore, 'wake_moved');
        return;
      }
      delete state.wakeNotBefore;
    }
    const base = {
      at: iso(nowMs),
      stimulus: {
        id: s.id,
        key: s.key,
        kind: s.kind,
        priority: s.priority,
        depth: s.depth,
        count: s.count,
      },
    };
    if (s.depth > cfg.chain_depth_max) {
      record({
        ...base,
        outcome: 'chain_stopped',
        code: 'chain_limit',
        workingSet: [],
        actions: [],
      });
      persist(s, nowMs, { workingSet: [], leftOut: [] }, []);
      return;
    }
    today(nowMs).steps++;
    upkeep(nowMs);
    save();
    const decided = await deps.step(s, nowMs, undefined, stepContext(s, nowMs));
    if (!decided.ok) {
      // Not dropped: it comes back later (a spent budget waits an hour), at most three times.
      const failures = (typeof s.payload.failures === 'number' ? s.payload.failures : 0) + 1;
      record({
        ...base,
        outcome: 'step_failed',
        code: decided.error.code,
        workingSet: [],
        actions: [],
      });
      persist(s, nowMs, { workingSet: [], leftOut: [] }, []);
      if (failures > STEP_TRIES) {
        giveUp(s, decided.error.code);
        return;
      }
      requeue(s, nowMs + (decided.error.code === 'budget_exceeded' ? 60 : 10) * MINUTE, {
        ...s.payload,
        failures,
      });
      return;
    }
    const d = decided.value;
    const actions: StepActionLog[] = [];
    const rows: { raw: unknown; accepted: boolean; reason?: string; outcome?: string }[] = [];
    const gateCtx: GateContext = {
      nowMs,
      audience: s.audience,
      mind: deps.mind,
      ownerId: deps.ownerId,
      quietUntil: deps.gates.quietUntil,
      busyUntil,
      conversationUntil: deps.gates.conversationUntil,
      outreachAllowed: deps.gates.outreachAllowed,
      budgetStopped: deps.gates.budgetStopped,
      ...(deps.gates.webNextMs !== undefined ? { webNextMs: deps.gates.webNextMs } : {}),
      ...(deps.gates.media !== undefined ? { media: deps.gates.media } : {}),
      kinds: cfg.kinds,
      lastAccepted: (k) => state.lastAccepted[k],
      wake: { minMinutes: cfg.wake_min_minutes, maxMinutes: cfg.wake_max_minutes },
      unanswered: (person) => unansweredOf(person, nowMs),
      away,
      staleCommitmentMs: cfg.stale_commitment_days * 24 * 60 * MINUTE,
    };
    for (const raw of d.actions) {
      const parsed = mindActionSchema.safeParse(raw);
      if (!parsed.success) {
        const kind =
          typeof raw === 'object' && raw !== null && 'kind' in raw && typeof raw.kind === 'string'
            ? raw.kind.slice(0, 40)
            : 'unknown';
        // Not on her menu at all, or a known kind with wrong fields.
        const code = (ACTION_KINDS as readonly string[]).includes(kind)
          ? 'invalid_action'
          : 'unknown_action';
        actions.push({ kind, nodeIds: [], outcome: 'rejected', code });
        rows.push({ raw, accepted: false, reason: code });
        reject({ kind }, s, code, undefined);
        continue;
      }
      // Quiet mode refuses every self-initiated message at send: do not even ask for one.
      // The same action on the same target, refused lately for good: refused again at once.
      const before = refusedBefore(parsed.data as MindAction, nowMs);
      const verdict:
        | GateVerdict
        | { ok: false; code: 'quiet_mode'; retryAtMs: number }
        | { ok: false; code: 'repeated_refusal'; detail: string }
        | { ok: false; code: 'own_time'; detail: string } =
        before !== undefined
          ? { ok: false, code: 'repeated_refusal', detail: before }
          : OUTBOUND.has(parsed.data.kind) &&
              (deps.gates.quietMode?.() === true || owner?.quiet === true)
            ? { ok: false, code: 'quiet_mode', retryAtMs: Number.POSITIVE_INFINITY }
            : s.payload.why === OWN_TIME && !OWN_TIME_KINDS.has(parsed.data.kind)
              ? { ok: false, code: 'own_time', detail: 'this wake is your own time' }
              : gateAction(parsed.data as MindAction, gateCtx);
      if (!verdict.ok) {
        const a = parsed.data as MindAction;
        actions.push({
          kind: a.kind,
          nodeIds: actionNodeIds(a),
          ...('personId' in a ? { personId: a.personId } : {}),
          outcome: 'rejected',
          code: verdict.code,
        });
        rows.push({ raw: a, accepted: false, reason: verdict.code });
        reject(
          a,
          s,
          verdict.code,
          'retryAtMs' in verdict ? verdict.retryAtMs : undefined,
          'detail' in verdict ? verdict.detail : undefined,
        );
        continue;
      }
      const a = verdict.action;
      const entry = (outcome: 'accepted' | 'rejected', code: string): StepActionLog => ({
        kind: a.kind,
        nodeIds: actionNodeIds(a),
        ...('personId' in a ? { personId: a.personId } : {}),
        outcome,
        code,
      });
      if (a.kind === 'rest') {
        actions.push(entry('accepted', 'rest'));
        rows.push({ raw: a, accepted: true, outcome: 'rest' });
        continue;
      }
      if (a.kind === 'wake_at') {
        const dueMs = nowMs + a.minutes * MINUTE;
        const waiting = queue.list().find((q) => q.key === 'wake');
        const earlier = waiting !== undefined && Date.parse(waiting.dueAt) < dueMs;
        // A wake already set sooner stays, unless she asks to move it later.
        let code: string = verdict.note ?? 'wake_set';
        if (earlier && a.replace === true) {
          state.wakeNotBefore = dueMs;
          code = 'wake_moved';
        } else if (earlier) code = 'wake_kept';
        else if (state.wakeNotBefore !== undefined && dueMs < state.wakeNotBefore)
          delete state.wakeNotBefore;
        add({
          key: 'wake',
          kind: 'wake',
          priority: 3,
          dueAt: iso(dueMs),
          audience: s.audience,
          payload: { why: a.why },
        });
        state.lastAccepted[a.kind] = nowMs;
        actions.push(entry('accepted', code));
        rows.push({ raw: a, accepted: true, outcome: code });
        continue;
      }
      const exec = deps.executors[a.kind];
      if (!exec) {
        actions.push(entry('rejected', 'no_executor'));
        rows.push({ raw: a, accepted: false, reason: 'no_executor' });
        reject(a, s, 'no_executor', undefined);
        continue;
      }
      let out: ActOutcome;
      try {
        out = await exec(a, s);
      } catch (e) {
        logger.warn({ err: toError(e), kind: a.kind }, 'executor threw');
        out = { ok: false, code: 'threw' };
      }
      if (!out.ok) {
        actions.push(entry('rejected', `failed:${out.code}`));
        rows.push({ raw: a, accepted: true, outcome: `failed:${out.code}` });
        reject(a, s, 'failed', undefined, out.code);
        continue;
      }
      state.lastAccepted[a.kind] = nowMs;
      if (out.eventId !== undefined)
        state.outbound[out.eventId] = {
          action: a,
          audience: s.audience,
          depth: s.depth,
          atMs: nowMs,
          ...(out.offer === true ? { offer: true } : {}),
        };
      actions.push(entry('accepted', verdict.note ?? out.code));
      rows.push({ raw: a, accepted: true, outcome: verdict.note ?? out.code });
    }
    // Deadlines it saw become stimuli of their own (a due time, the end of a situation).
    for (const dl of d.deadlines)
      if (dl.atMs - nowMs <= 24 * 60 * MINUTE)
        add({
          key: `deadline:${dl.nodeId}`,
          kind: 'deadline',
          priority: 1,
          dueAt: iso(dl.atMs),
          audience: dl.audience,
          nodeId: dl.nodeId,
          ...(dl.personId !== undefined ? { personId: dl.personId } : {}),
          payload: { nodeId: dl.nodeId },
        });
    save();
    record({ ...base, outcome: 'decided', workingSet: d.workingSet, actions });
    persist(
      s,
      nowMs,
      {
        ...(d.thought !== undefined ? { thought: d.thought } : {}),
        workingSet: d.workingSet,
        leftOut: d.leftOut,
      },
      rows,
    );
  };

  const pump = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      for (;;) {
        const s = queue.takeDue(clock.nowMs());
        if (!s) break;
        current = {
          key: s.key,
          kind: s.kind,
          startedAt: iso(clock.nowMs()),
          ...(s.nodeId !== undefined ? { nodeId: s.nodeId } : {}),
        };
        try {
          await handle(s);
        } catch (e) {
          logger.error({ err: toError(e), key: s.key }, 'mind step crashed');
        } finally {
          current = undefined;
          queue.done(s.id);
        }
        // stop() may come while a step runs.
        if (isStopped()) break;
      }
      ensureWake();
      ensureOwnTime();
    } finally {
      running = false;
      arm();
    }
  };

  // ------------------------------------------------------------ digests

  const armDigest = (lane: string): void => {
    const d = state.digests[lane];
    if (!d || stopped || !deps.digest) return;
    const old = digestTimers.get(lane);
    if (old !== undefined) clock.clearTimeout(old);
    const due = d.retryAtMs ?? d.lastMs + cfg.turn_digest_after_minutes * MINUTE;
    digestTimers.set(
      lane,
      clock.setTimeout(
        () => {
          digestTimers.delete(lane);
          void runDigest(lane);
        },
        Math.max(0, due - clock.nowMs()),
      ),
    );
  };

  const runDigest = async (lane: string): Promise<void> => {
    const d = state.digests[lane];
    const digest = deps.digest;
    if (!d || !digest) return;
    Reflect.deleteProperty(state.digests, lane);
    save();
    const audience = asVisibility(d.audience) ?? privateTo(d.personId);
    // Start after the last message an earlier digest read: nothing is digested twice.
    const done = state.digested[lane];
    const sinceMs = done !== undefined ? Math.max(d.sinceMs, done.lastMs) : d.sinceMs;
    const r = await digest(
      lane,
      sinceMs,
      { personId: d.personId, audience },
      undefined,
      done?.lastId,
    );
    if (!r.ok) {
      // Tried again later: once, or up to three times when the budget was spent.
      const retries = (d.retries ?? 0) + 1;
      const budget = r.error.code === 'budget_exceeded';
      const retry = retries <= (budget ? 3 : 1);
      logger.warn({ lane, code: r.error.code, retries, retry }, 'turn digest failed');
      deps.notify({
        type: 'mind_digest',
        lane,
        situations: 0,
        commitments: 0,
        code: r.error.code,
        retry,
      });
      if (retry) {
        // A conversation that moved meanwhile keeps its own (later) timer.
        const now = state.digests[lane];
        if (now === undefined) {
          state.digests[lane] = {
            ...d,
            retries,
            retryAtMs: clock.nowMs() + (budget ? 60 : 10) * MINUTE,
          };
          save();
          armDigest(lane);
        }
        return;
      }
    } else {
      // Nothing new since the last digest: no step for it.
      if (r.value.empty === true) return;
      if (r.value.cursor) {
        state.digested[lane] = r.value.cursor;
        save();
      }
      deps.notify({
        type: 'mind_digest',
        lane,
        situations: r.value.situations.length,
        commitments: r.value.commitments.length,
      });
      // A promise new in this conversation, or one an answer here opened again: work on it soon.
      for (const c of r.value.commitments)
        if (!c.merged)
          attend({ nodeId: c.id, why: 'new_commitment', audience, personId: d.personId });
      for (const id of r.value.resumed ?? [])
        attend({ nodeId: id, why: 'resumed', audience, personId: d.personId });
      for (const sit of r.value.situations)
        add({
          key: `deadline:${sit.id}`,
          kind: 'deadline',
          priority: 1,
          dueAt: sit.endsAt,
          audience,
          nodeId: sit.id,
          personId: d.personId,
          payload: { nodeId: sit.id, situationEnded: true, estimated: sit.estimated },
        });
    }
    add({
      key: `digest:${lane}`,
      kind: 'turn_digest',
      priority: 1,
      dueAt: iso(clock.nowMs()),
      audience,
      personId: d.personId,
      payload: {
        lane,
        ...(r.ok
          ? {
              situations: r.value.situations.map((x) => x.id),
              commitments: r.value.commitments.map((x) => x.id),
              ...(r.value.answered ? { answered: r.value.answered } : {}),
            }
          : { digest: 'failed' }),
      },
    });
  };

  const attend: CognitiveLoop['attend'] = (n) => {
    add({
      key: `attend:${n.nodeId}`,
      kind: 'deadline',
      priority: 1,
      dueAt: iso(clock.nowMs()),
      audience: n.audience,
      nodeId: n.nodeId,
      ...(n.personId !== undefined ? { personId: n.personId } : {}),
      payload: {
        nodeId: n.nodeId,
        why: n.why,
        ...(n.title !== undefined ? { summary: n.title.slice(0, 160) } : {}),
      },
    });
  };

  const heardFrom = (person: PersonId, at: string): void => {
    const atMs = Number.isFinite(Date.parse(at)) ? Date.parse(at) : clock.nowMs();
    state.lastHeard[person] = Math.max(state.lastHeard[person] ?? 0, atMs);
    // Only recent ones matter (an away situation older than a week has long closed).
    for (const [p, ms] of Object.entries(state.lastHeard))
      if (atMs - ms > UNANSWERED_TTL_MS) Reflect.deleteProperty(state.lastHeard, p);
    Reflect.deleteProperty(state.unanswered, person);
    save();
    try {
      const closed = deps.mind.endAwaySituations(person, atMs);
      if (closed.length > 0) logger.info({ closed: closed.length }, 'away situations over');
    } catch (e) {
      logger.warn({ err: toError(e) }, 'away situations not closed');
    }
  };

  const noteActivity: CognitiveLoop['noteActivity'] = ({ lane, personId, audience }) => {
    const nowMs = clock.nowMs();
    const d = state.digests[lane];
    // New activity: the digest waits for the pause again (a pending retry is folded in).
    state.digests[lane] = {
      personId,
      audience,
      sinceMs: d?.sinceMs ?? nowMs - 60 * MINUTE,
      lastMs: nowMs,
      ...(d?.retries !== undefined ? { retries: d.retries } : {}),
    };
    save();
    armDigest(lane);
  };

  return {
    start() {
      // Off: nothing runs (stimuli still queue and wait for the next start).
      if (!stopped || !cfg.enabled) return;
      stopped = false;
      // Jobs a previous process started and never finished: their end comes back as an error.
      for (const key of Object.keys(state.jobs)) jobEnded(key, 'interrupted', true);
      for (const lane of Object.keys(state.digests)) armDigest(lane);
      ensureWake();
      ensureOwnTime();
      arm();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
      for (const t of digestTimers.values()) clock.clearTimeout(t);
      digestTimers.clear();
    },
    enqueue: (s, depth) => {
      add(s, depth);
    },
    attend,
    trackJob(j) {
      state.jobs[j.key] = {
        kind: j.kind,
        audience: j.audience,
        ...(j.nodeId !== undefined ? { nodeId: j.nodeId } : {}),
        depth: j.depth,
        startedMs: clock.nowMs(),
      };
      save();
      let ended = false;
      return (outcome, error = false) => {
        if (ended) return;
        ended = true;
        jobEnded(j.key, outcome, error);
      };
    },
    perceive(p) {
      try {
        deps.perceive?.(p);
      } catch (e) {
        logger.warn({ err: toError(e) }, 'percept not recorded in the mind');
      }
      if (p.personId === null || p.lane === null) return;
      // They wrote: what she wrote first is answered, and an away situation is over (public
      // chatter counts only for the owner and for someone with a message of hers waiting).
      if (
        (p.modality === 'text' || p.modality === 'speech') &&
        p.final &&
        (p.audience.kind === 'private' ||
          p.personId === deps.ownerId ||
          state.unanswered[p.personId] !== undefined)
      )
        heardFrom(p.personId, p.at);
      if (p.modality === 'presence') {
        add({
          key: `presence:${p.personId}`,
          kind: 'presence',
          priority: 2,
          dueAt: p.at,
          audience: p.audience,
          personId: p.personId,
          payload: { change: p.text.slice(0, 40), source: p.source },
        });
        return;
      }
      // Only private conversations are digested (a group chat is not one person's life).
      if (
        (p.modality === 'text' || p.modality === 'speech') &&
        p.final &&
        p.audience.kind === 'private'
      )
        noteActivity({ lane: p.lane, personId: p.personId, audience: p.audience });
    },
    noteActivity,
    turnFinished({ eventIds, status, messageId, pictures }) {
      for (const id of eventIds) {
        const o = state.outbound[id];
        if (!o) continue;
        Reflect.deleteProperty(state.outbound, id);
        const a = mindActionSchema.safeParse(o.action);
        // Sent: it stands unanswered until the person writes.
        if (status === 'replied' && a.success && OUTBOUND.has(a.data.kind)) {
          const act = a.data as MindAction;
          const person = 'personId' in act ? act.personId : deps.ownerId;
          const nowMs = clock.nowMs();
          state.unanswered[person] = [
            ...unansweredOf(person, nowMs),
            { atMs: nowMs, kind: act.kind, ids: actionNodeIds(act), audience: o.audience },
          ].slice(-10);
        }
        if (status === 'replied' && a.success && a.data.kind === 'deliver' && o.offer === true) {
          // Only offered (a short line, the rest when they want it): it stays undelivered.
          const w = deps.mind.markOffered(
            a.data.nodeIds,
            messageId ?? id,
            createTaint(privateTo(a.data.personId)),
          );
          if (!w.ok) logger.warn({ code: w.error.code, event_id: id }, 'offer not marked');
          else logger.info({ nodes: a.data.nodeIds, event_id: id }, 'offered');
        } else if (status === 'replied' && a.success && a.data.kind === 'deliver') {
          const w = deps.mind.markDelivered(
            a.data.nodeIds,
            messageId ?? id,
            createTaint(privateTo(a.data.personId)),
            { pictures: pictures ?? 0 },
          );
          if (!w.ok) logger.warn({ code: w.error.code, event_id: id }, 'delivery not marked');
          else logger.info({ nodes: a.data.nodeIds, event_id: id }, 'delivered');
        } else if (status === 'replied' && a.success && a.data.kind === 'ask_owner') {
          // Asked only now that the message went out: a pending question is never sent again,
          // and only an asked one can be answered by a later message.
          const w = deps.mind.markAsked(a.data.askId, messageId ?? id, createTaint(ownerAudience));
          if (!w.ok) logger.warn({ code: w.error.code, event_id: id }, 'ask not marked asked');
        } else if (status !== 'replied' && a.success) {
          const audience = asVisibility(o.audience) ?? ownerAudience;
          reject(
            a.data,
            {
              id,
              key: `outbound:${id}`,
              kind: 'rejected_action',
              priority: 2,
              dueAt: iso(clock.nowMs()),
              audience,
              payload: {},
              count: 1,
              depth: o.depth,
              enqueuedAt: iso(clock.nowMs()),
            },
            `not_sent:${status}`,
            undefined,
          );
        }
      }
      save();
    },
    rejectedAtSend({ eventId, rule, retryAtMs }) {
      const o = state.outbound[eventId];
      if (!o) return;
      Reflect.deleteProperty(state.outbound, eventId);
      save();
      const a = mindActionSchema.safeParse(o.action);
      if (!a.success) return;
      const audience = asVisibility(o.audience) ?? ownerAudience;
      reject(
        a.data,
        {
          id: eventId,
          key: `outbound:${eventId}`,
          kind: 'rejected_action',
          priority: 2,
          dueAt: iso(clock.nowMs()),
          audience,
          payload: {},
          count: 1,
          depth: o.depth,
          enqueuedAt: iso(clock.nowMs()),
        },
        rule,
        retryAtMs,
      );
    },
    pump,
    status() {
      const next = queue.nextDueMs();
      return {
        queue: queue.list(),
        nextDueAt: next === undefined ? null : iso(next),
        running,
        today: { ...today(clock.nowMs()) },
      };
    },
    steps: () => [...steps],
    pending: () =>
      queue.list().map((q) => ({
        key: q.key,
        kind: q.kind,
        priority: q.priority,
        dueAt: q.dueAt,
        ...(q.nodeId !== undefined ? { nodeId: q.nodeId } : {}),
        ...(q.personId !== undefined ? { personId: q.personId } : {}),
        summary: `${q.kind}${q.count > 1 ? ` ×${String(q.count)}` : ''}${
          q.depth > 0 ? ` (chain ${String(q.depth)})` : ''
        }${typeof q.payload.reason === 'string' ? `: ${q.payload.reason.slice(0, 40)}` : ''}`,
        audience: q.audience,
      })),
    running: () => current,
    nextWake: () => {
      const w = queue.list().find((q) => q.kind === 'wake');
      return w
        ? {
            at: w.dueAt,
            why:
              w.payload.why === 'idle'
                ? 'idle'
                : w.payload.why === OWN_TIME
                  ? 'her own time'
                  : 'set by her',
          }
        : undefined;
    },
  };
}
