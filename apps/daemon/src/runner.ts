import {
  formatHhMm,
  formatWeekdayTime,
  toError,
  type ChannelId,
  type Clock,
  type TimerHandle,
  type Logger,
  type Mode,
  type PersonId,
} from '@yuki/kernel';
import type { FrontSource, YukiEvent } from '@yuki/events';
import {
  dataBlock,
  imageMarker,
  messageLength,
  shouldComprehend,
  type Comprehender,
  type Comprehension,
  type BuiltContext,
  type ClosingVerdict,
  type ContextBuilder,
  type TurnInput,
} from '@yuki/context';
import {
  RATIONALE_INSTRUCTION,
  createDeltaChannel,
  type Agent,
  type AgentResult,
  type ClosingClassifier,
  type PreActCall,
  type PreActor,
  type ReplyDelta,
} from '@yuki/agent';
import type { CallOrigin, LlmMessage, ToolDefinition } from '@yuki/llm';
import {
  canSee,
  createTaint,
  joinTaint,
  privateTo,
  type DayEventRepository,
  type RunTrace,
  type TraceStore,
  type MessageRepository,
  type SessionRepository,
} from '@yuki/memory';
import { replySimilarity, type Delivered, type TextSink, type YukiOutput } from '@yuki/outputs';
import {
  gateClauses,
  type ReplyChannel,
  type Turn,
  type TurnOutcome,
  type TurnRunner,
} from '@yuki/orchestrator';
import type { Perception } from '@yuki/perception';
import type { ExpressionStage } from './expressions.js';
import { createReplyTiming, type ReplyTiming } from './reply-timing.js';
import type { ContentFilter } from '@yuki/outputs';
import { withoutDmInvites } from '@yuki/orchestrator';

/** Runner notices for the activity log. */
export type RunnerNotice =
  | { type: 'reply_held'; runId: string; lane: ChannelId; reason: string }
  | { type: 'run_failed'; lane: ChannelId; error: string }
  | {
      type: 'content_filter';
      runId: string;
      lane: ChannelId;
      front: string;
      layer: string;
      /** The rule category it hit (never the matched words). */
      rule: string;
      action: 'rewritten' | 'deflected' | 'held' | 'logged';
    };

/** How long what went wrong in her last turn in a lane is still shown in her next one. */
const MISSED_FRESH_MS = 6 * 3_600_000;

/** The one line sent when the budget stops replies. */
export const BUDGET_APOLOGY =
  "(i'm out of budget for today, so i'm going quiet until tomorrow. sorry!)";

/**
 * Run the comprehension step with a hard time limit (the run's own signal still aborts
 * it): past `timeoutMs` the step is aborted and the reply goes on without it.
 */
export async function comprehendWithin(
  c: { step: Comprehender },
  timeoutMs: number,
  signal: AbortSignal | undefined,
  input: Omit<Parameters<Comprehender['comprehend']>[0], 'signal'>,
  clock: Pick<Clock, 'setTimeout' | 'clearTimeout'>,
): Promise<{ value: Comprehension | undefined; timedOut: boolean }> {
  const ctl = new AbortController();
  const onAbort = (): void => {
    ctl.abort();
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  let handle: TimerHandle | undefined;
  const late = new Promise<{ value: undefined; timedOut: true }>((resolve) => {
    handle = clock.setTimeout(() => {
      ctl.abort();
      resolve({ value: undefined, timedOut: true });
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      c.step
        .comprehend({ ...input, signal: ctl.signal })
        .then((r) => ({ value: r.ok ? r.value : undefined, timedOut: false })),
      late,
    ]);
  } finally {
    if (handle !== undefined) clock.clearTimeout(handle);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Dependencies of {@link createTurnRunner}. */
export type TurnRunnerDeps = {
  ownerId: PersonId;
  /**
   * The comprehension step: on private message turns that need it, a quick reading of
   * the message against the State block, shown with the turn (absent: none).
   */
  comprehender?: {
    step: Comprehender;
    timezone: string;
    /** The longest the step may take; past it the reply goes on without it (default 1800). */
    timeoutMs?: number;
  };
  /**
   * The tools a turn may be offered (the capability registry: the same set everywhere
   * except for safety and privacy). Absent or undefined: the registry's own run-kind rules.
   */
  toolsFor?: (turn: Turn, audience: Turn['visibility']) => string[] | undefined;
  /**
   * Her thinking before she answers (message turns): a model may choose tools to use
   * first; they run at the start of the reply's run. Absent: off.
   */
  preAct?: {
    actor: PreActor;
    timeoutMs: number;
    maxCalls: number;
    /** The definitions of the tools it may choose, of those the turn is offered. */
    definitions: (offered: readonly string[] | undefined) => ToolDefinition[];
  };
  /**
   * A streamed reply's first piece may end at a comma once it holds this many
   * characters (still checked like every piece), so speech starts sooner; absent or 0: off.
   */
  firstChunkMinChars?: number;
  /** A tool is about to run in a lane's turn (the talk page shows her reading). */
  onToolCall?: (lane: ChannelId, name: string) => void;
  /**
   * A group channel's topic turn: may she add something real? (one utility
   * call; false skips the turn, true or a failed check runs it).
   */
  roomCheck?: (roomText: string) => Promise<boolean>;
  /** The persona mode of a lane (a channel's `persona_mode`), if any. */
  personaModeFor?: (lane: ChannelId) => string | undefined;
  /** People a text names whose Discord presence she sees now (presence on only). */
  presenceNamed?: (text: string) => readonly { id: PersonId; name: string }[];
  /**
   * A delivered reply that carried the inner state, with the thought and
   * finding it showed: recorded to measure whether her mind reaches her
   * replies. Must not throw; it runs after delivery and never delays a reply.
   */
  noteInner?: (x: {
    runId: string;
    lane: ChannelId;
    visibility: Turn['visibility'];
    reply: string;
    inner: NonNullable<BuiltContext['inner']>;
  }) => void;
  /** The turn text as a vector for semantic recall (undefined on any failure). */
  embedQuery?: (text: string) => Promise<Float32Array | undefined>;
  /** The output content filter: every reply passes it with its front's profile. */
  contentFilter?: ContentFilter;
  clock: Clock;
  logger: Logger;
  sessions: Pick<SessionRepository, 'current'>;
  messages: Pick<
    MessageRepository,
    'append' | 'setPlatformMessageId' | 'idForEvent' | 'listChannel' | 'setMood'
  >;
  builder: ContextBuilder;
  agent: Agent;
  perception: Perception;
  sink: TextSink;
  mode: () => Mode;
  notify: (n: RunnerNotice) => void;
  /** Notable events for the Today layer. */
  dayEvents?: Pick<DayEventRepository, 'record'>;
  /** Record that a reply was written with these stale promises to ask about. */
  markPromisesAsked?: (ids: readonly string[]) => void;
  /**
   * The context limit of the chat role's primary model (`max_context − max_output − 10%`),
   * undefined when its window is not configured.
   */
  contextLimit?: () => number | undefined;
  /** A reply went out: the per-reply activity log line (run id, lane, length). */
  onReply?: (r: { runId: string; lane: string; chars: number }) => void;
  /** Owner-only run traces. */
  traces?: Pick<TraceStore, 'amend'>;
  /** `debug.rationale`: ask the chat model for a private rationale (trace only). */
  rationale?: boolean;
  /** Regenerate once when a reply is more similar than this to the previous one (1 disables). */
  repetitionThreshold?: number;
  /**
   * The length check: a reply longer than `ratio` times the message it answers and longer
   * than `minChars`, or a message she starts herself longer than `proactiveMaxChars`, is
   * written again once, shorter; the shorter one goes out. Absent or 0: off. Streamed
   * replies are never rewritten.
   */
  length?: { ratio: number; minChars: number; proactiveMaxChars: number };
  /** Human lane name for event lines, e.g. `discord #general`. */
  laneLabel?: (lane: ChannelId) => string;
  /** Code-chosen expressions; absent: replies go out as written. */
  expressions?: ExpressionStage;
  /**
   * The closing classifier for DM message turns: started with the turn, in
   * parallel with perception; past `timeoutMs`, below `minConfidence` or on an error the
   * turn counts as not leaving. Absent: every turn counts as not leaving.
   */
  closing?: {
    classifier: ClosingClassifier;
    minConfidence: number;
    timeoutMs: number;
    /** The zone for the line times and the time now the classifier reads; absent: no times. */
    timezone?: string;
    /**
     * The person is leaving to do something ("shower and GTA"), or said what they will do at a
     * stated time ("coffee in an hour"): keep it as a thread, with the clock time code computed.
     */
    recordActivity?: (a: {
      person: { id: PersonId; name: string };
      activity: string;
      leaving: boolean;
      /** When they said it (their newest message). */
      saidAt: Date;
      /** When it starts, from their stated time; absent when they gave none. */
      startsAt?: Date;
      visibility: Turn['visibility'];
      eventId: string | undefined;
    }) => void;
  };
};

/** The closing classifier's result on one turn, as the trace keeps it. */
type ClosingTrace = NonNullable<RunTrace['closing']>;

type MessageEvent = Extract<YukiEvent, { kind: 'message' }>;

/** Dependencies of {@link createDeliveryRecorder}. */
export type DeliveryRecorderDeps = Pick<
  TurnRunnerDeps,
  'messages' | 'dayEvents' | 'laneLabel' | 'logger' | 'onReply'
>;

/**
 * Stores a delivered reply as a Yuki message (with its platform id) and notes
 * delivered proactive messages in Today. Used right after delivery, and by
 * the outbox for replies delivered late.
 */
export function createDeliveryRecorder(
  deps: DeliveryRecorderDeps,
): (out: YukiOutput, delivered: Delivered) => string | undefined {
  const laneText = deps.laneLabel ?? ((lane: ChannelId) => lane);
  return (out, delivered) => {
    const rec = out.record;
    if (!rec) return undefined;
    const { id } = deps.messages.append({
      sessionId: rec.sessionId,
      role: 'yuki',
      channel: out.channel,
      text: out.text,
      visibility: rec.label,
      eventIds: rec.eventIds,
      ...(out.runId !== '' ? { runId: out.runId } : {}),
      ...(out.mood !== undefined ? { mood: out.mood } : {}),
      ...(out.expression !== undefined ? { expression: out.expression } : {}),
      // Only what actually went: a front that cannot send pictures leaves them out.
      ...(delivered.attached !== undefined && delivered.attached.length > 0
        ? { attachments: delivered.attached }
        : {}),
    });
    const first = delivered.platformMessageIds[0];
    if (first !== undefined) deps.messages.setPlatformMessageId(id, first);
    // The per-reply line carries the run id, so `yukictl trace <run id>` finds the trace.
    deps.logger.info(
      { run_id: out.runId, lane: out.channel, message_id: id, chars: out.text.length },
      'reply delivered',
    );
    deps.onReply?.({ runId: out.runId, lane: out.channel, chars: out.text.length });
    const p = rec.proactive;
    if (p) {
      const requested = p.origin === 'requested';
      deps.dayEvents?.record({
        kind: requested ? 'reminder_fired' : 'proactive_sent',
        channel: out.channel,
        personId: p.personId,
        text: requested
          ? `reminder for ${p.personName} delivered in ${laneText(out.channel)}`
          : `wrote first to ${p.personName} in ${laneText(out.channel)}`,
        visibility: rec.label,
      });
    }
    return id;
  };
}

/**
 * Runs a turn: store the input, perceive attachments, build the
 * context, run the agent, deliver the reply through the (guarded) sink and
 * store it. The orchestrator decides when; this decides nothing.
 */
export function createTurnRunner(deps: TurnRunnerDeps): TurnRunner {
  const laneText = deps.laneLabel ?? ((lane: ChannelId) => lane);
  const recordDelivered = createDeliveryRecorder(deps);
  const trace = (runId: string, patch: Parameters<TraceStore['amend']>[1]): void => {
    if (runId !== '') deps.traces?.amend(runId, patch);
  };
  const ownerOnly = privateTo(deps.ownerId);
  /**
   * The work of a run that waits for its delivery (the promise check, a mood label made
   * after the fact): a mood found then goes on the stored message. Never delays the reply.
   */
  const afterDelivered = (
    result: AgentResult,
    messageId: string | undefined,
    lane: ChannelId,
    label: Turn['visibility'],
  ): void => {
    // A tool she tried that failed: she sees it in her next turn here.
    const failed = [...new Set(result.toolCalls.filter((c) => !c.ok).map((c) => c.name))];
    if (failed.length > 0)
      noteMissed(lane, `a tool you tried did not work (${failed.join(', ')})`, label);
    if (!result.afterDelivery) return;
    result
      .afterDelivery()
      .then((after) => {
        if (after.mood !== undefined && after.mood !== null && messageId !== undefined)
          deps.messages.setMood(messageId, after.mood);
        const p = after.promise;
        if (p.status === 'flagged' && !p.resolved)
          noteMissed(
            lane,
            `you said you would ${JSON.stringify(p.what)}, but it could not be kept as a promise: record it with promise_add if you still mean it`,
            label,
          );
      })
      .catch((e: unknown) => {
        deps.logger.warn({ err: toError(e), run_id: result.runId }, 'after-delivery check failed');
      });
  };
  /** What went wrong in her last turn per lane, shown once in her next State there. */
  const missedByLane = new Map<
    ChannelId,
    { text: string; label: Turn['visibility']; atMs: number }
  >();
  const noteMissed = (lane: ChannelId, text: string, label: Turn['visibility']): void => {
    const nowMs = deps.clock.nowMs();
    const prev = missedByLane.get(lane);
    const keep = prev && nowMs - prev.atMs <= MISSED_FRESH_MS ? prev : undefined;
    const joined = keep ? joinTaint(keep.label, label) : undefined;
    missedByLane.set(lane, {
      text: keep ? `${keep.text}; ${text}` : text,
      label: joined?.ok === true ? joined.value : label,
      atMs: nowMs,
    });
  };
  /** The lane's missed note, if fresh; taken once. */
  const takeMissed = (
    lane: ChannelId,
  ): { text: string; visibility: Turn['visibility'] } | undefined => {
    const m = missedByLane.get(lane);
    missedByLane.delete(lane);
    if (!m || deps.clock.nowMs() - m.atMs > MISSED_FRESH_MS) return undefined;
    return { text: m.text, visibility: m.label };
  };
  /** Notify the activity log; held and failed deliveries also go to Today, owner-only. */
  const notify = (n: RunnerNotice): void => {
    deps.notify(n);
    if (n.type === 'reply_held')
      deps.dayEvents?.record({
        kind: 'delivery_held',
        channel: n.lane,
        personId: null,
        text: `a reply in ${laneText(n.lane)} was held (${n.reason})`,
        visibility: ownerOnly,
      });
    else
      deps.dayEvents?.record({
        kind: 'run_failed',
        channel: n.lane,
        personId: null,
        text: `a reply in ${laneText(n.lane)} failed`,
        visibility: ownerOnly,
      });
  };
  /**
   * Classify whether the person is leaving. Never rejects: a timeout or an
   * error is a not-leaving result with its status, so the reply is never held up long.
   */
  const classifyClosing = async (
    turn: Turn,
    audience: Turn['visibility'],
    signal: AbortSignal,
  ): Promise<{ verdict: ClosingVerdict; trace: ClosingTrace }> => {
    const cfg = deps.closing;
    const person = turn.person;
    if (!cfg || !person)
      return { verdict: { leaving: false }, trace: { status: 'off', leaving: false } };
    const tz = cfg.timezone;
    const lines = deps.messages.listChannel(turn.lane, audience, { limit: 6 }).map((m) => ({
      from: m.role === 'yuki' ? ('yuki' as const) : ('person' as const),
      text: m.text,
      ...(tz !== undefined ? { at: formatHhMm(new Date(m.ts), tz) } : {}),
    }));
    const now = tz !== undefined ? formatWeekdayTime(deps.clock.now(), tz) : undefined;
    const ctrl = new AbortController();
    const onAbort = () => {
      ctrl.abort();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const started = deps.clock.nowMs();
    let timer: ReturnType<Clock['setTimeout']> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = deps.clock.setTimeout(() => {
        resolve('timeout');
      }, cfg.timeoutMs);
    });
    try {
      const r = await Promise.race([
        cfg.classifier.classify(
          { name: person.name, lines, ...(now !== undefined ? { now } : {}) },
          ctrl.signal,
        ),
        timeout,
      ]);
      const latencyMs = deps.clock.nowMs() - started;
      if (r === 'timeout') {
        ctrl.abort();
        return {
          verdict: { leaving: false },
          trace: { status: 'timeout', leaving: false, latencyMs },
        };
      }
      if (!r.ok)
        return {
          verdict: { leaving: false },
          trace: { status: 'error', leaving: false, latencyMs, error: r.error.code },
        };
      const leaving = r.value.leaving && r.value.confidence >= cfg.minConfidence;
      const activity = r.value.activity?.trim() ? r.value.activity.trim().slice(0, 200) : null;
      const inMinutes = activity !== null ? r.value.inMinutes : null;
      const last = turn.events.at(-1);
      const saidAt = last ? new Date(last.ts) : deps.clock.now();
      // A time they stated becomes a clock time here, by code ("in an hour").
      if (activity !== null && (leaving || inMinutes !== null))
        cfg.recordActivity?.({
          person,
          activity,
          leaving,
          saidAt,
          ...(inMinutes !== null
            ? { startsAt: new Date(saidAt.getTime() + inMinutes * 60_000) }
            : {}),
          visibility: turn.visibility,
          eventId: last?.id,
        });
      return {
        verdict: { leaving, ...(leaving && activity !== null ? { activity } : {}) },
        trace: {
          status: 'ok',
          leaving,
          confidence: r.value.confidence,
          activity,
          ...(inMinutes !== null ? { inMinutes } : {}),
          latencyMs,
        },
      };
    } finally {
      if (timer !== undefined) deps.clock.clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  };

  const storeIncoming = (turn: Turn, sessionId: string): string[] => {
    const ids: string[] = [];
    for (const e of turn.events) {
      if (e.kind !== 'message') continue;
      const existing = deps.messages.idForEvent(e.id); // replay after a restart
      if (existing !== undefined) {
        ids.push(existing);
        continue;
      }
      const m: MessageEvent = e;
      const notes = m.meta.attachmentNotes ?? [];
      const text = [m.text ?? '', ...m.attachments.map((a) => imageMarker(a.caption)), ...notes]
        .filter((t) => t !== '')
        .join(' ');
      ids.push(
        deps.messages.append({
          sessionId,
          role: 'user',
          personId: m.person.id,
          channel: m.channel,
          text,
          visibility: m.visibility,
          eventIds: [m.id],
          ...(m.meta.platformMessageId !== undefined
            ? { platformMessageId: m.meta.platformMessageId }
            : {}),
        }).id,
      );
    }
    return ids;
  };

  const deliver = async (
    turn: Turn,
    runId: string,
    text: string,
    audience: Turn['visibility'],
    label: Turn['visibility'],
    sessionId: string,
    mood?: Parameters<TextSink['deliver']>[0]['mood'],
    expression?: string,
  ): Promise<boolean> => {
    const lastEvent = turn.events.at(-1);
    // Pictures she hands over with finished work (a delivery request names them).
    const pictures = turn.events.flatMap((e) =>
      e.kind === 'proactive_request'
        ? (e.meta.outreach?.deliver?.media ?? []).map((m) => m.path)
        : [],
    );
    const out: YukiOutput = {
      runId,
      channel: turn.lane,
      audience,
      text,
      ...(pictures.length > 0 ? { attachments: pictures.slice(0, 4) } : {}),
      ...(mood !== undefined ? { mood } : {}),
      ...(expression !== undefined ? { expression } : {}),
      // In a group channel a reply reference only answers a direct mention.
      ...(turn.kind === 'message' &&
      lastEvent &&
      (turn.room === undefined || turn.room.trigger === 'mention')
        ? { replyToEventId: (turn.events.findLast((e) => e.addressed) ?? lastEvent).id }
        : {}),
      record: {
        sessionId,
        label,
        eventIds: turn.eventIds,
        ...(turn.kind === 'proactive' && turn.person && turn.proactive
          ? {
              proactive: {
                origin: turn.proactive.origin,
                personId: turn.person.id,
                personName: turn.person.name,
              },
            }
          : {}),
      },
    };
    const r = await deps.sink.deliver(out);
    const at = deps.clock.now().toISOString();
    const guarded = !r.ok && (r.error.code === 'held_by_guard' || r.error.code === 'no_guard');
    const guard = {
      decision: guarded
        ? ('held' as const)
        : audience.kind === 'public'
          ? ('passed' as const)
          : ('not_public' as const),
      ...(!r.ok && guarded ? { reason: r.error.message } : {}),
    };
    if (!r.ok) {
      trace(runId, {
        guard,
        delivery: {
          status: guarded ? 'held' : 'failed',
          text,
          reason: `${r.error.code}: ${r.error.message}`,
          at,
        },
      });
      notify({ type: 'reply_held', runId, lane: turn.lane, reason: r.error.code });
      deps.logger.warn({ run_id: runId, code: r.error.code }, 'reply not delivered');
      return false;
    }
    // A queued reply is stored by the outbox's onDelivered once it is out.
    if (r.value.queued === true) {
      trace(runId, { guard, delivery: { status: 'queued', text, at } });
      deps.logger.info({ run_id: runId, lane: turn.lane }, 'reply queued in the outbox');
      return true;
    }
    trace(runId, {
      guard,
      delivery: { status: 'delivered', text, platformMessageIds: r.value.platformMessageIds, at },
    });
    const messageId = recordDelivered(out, r.value);
    // The stored message and the text said: the orchestrator hands them on (deliveries are marked).
    if (messageId !== undefined) turn.delivered = { messageId, text };
    return true;
  };

  /**
   * A streamed reply: the agent's deltas go through a clause gate (the run's
   * label must still fit the audience, and the content filter of the front must
   * pass each clause) into the lane's reply channel, whose act adapter checks
   * public output with the output guard clause by clause before anything leaves.
   * What was said is stored as the reply; an interrupt keeps only that part.
   * A spoken reply cannot be taken back, so the repetition check and the
   * filter's rewrite do not run here: a clause that fails ends the reply.
   */
  const streamTurn = async (x: {
    turn: Turn;
    channel: ReplyChannel;
    audience: Turn['visibility'];
    taint: ReturnType<typeof createTaint>;
    sessionId: string;
    run: (stream: {
      onDelta: (d: ReplyDelta) => void;
      onRunStarted: (id: string) => void;
    }) => Promise<AgentResult>;
    onRun: (runId: string) => void;
    inner: BuiltContext['inner'];
    stalePromiseIds: readonly string[];
    signal: AbortSignal;
    timing: ReplyTiming;
  }): Promise<TurnOutcome> => {
    const { turn, audience, taint } = x;
    const front = frontOf(turn.source);
    const deltas = createDeltaChannel();
    let stopped: string | undefined;
    /** The run id, once known (the deltas start before the run returns). */
    let runId = '';
    const gated = gateClauses(
      deltas.deltas,
      async (_said, clause) => {
        // A newer message took over before anything was said: say nothing.
        if (x.signal.aborted && turn.delivering !== true)
          return { ok: false, reason: 'superseded' };
        const label = taint.current();
        if (!label.ok || !canSee(label.value, audience)) return { ok: false, reason: 'taint' };
        if (deps.contentFilter) {
          const f = await deps.contentFilter.check(clause, front);
          if (!f.ok && f.action !== 'log') {
            notify({
              type: 'content_filter',
              runId,
              lane: turn.lane,
              front,
              layer: f.hits[0]?.layer ?? 'blocklist',
              rule: f.hits[0]?.category ?? 'blocked',
              action: 'held',
            });
            return { ok: false, reason: 'content_filter' };
          }
        }
        // From the first clause out, a newer message no longer supersedes this turn.
        turn.delivering = true;
        return { ok: true };
      },
      (reason) => {
        stopped = reason;
      },
      { firstChunkMinChars: deps.firstChunkMinChars ?? 0 },
    );
    const lastEvent = turn.events.at(-1);
    const replyTo =
      turn.kind === 'message' && lastEvent
        ? (turn.events.findLast((e) => e.addressed) ?? lastEvent).id
        : undefined;
    const labelNow = (): Turn['visibility'] => {
      const l = taint.current();
      const j = l.ok ? joinTaint(audience, l.value) : undefined;
      return j?.ok === true ? j.value : audience;
    };
    /** Started once the run has its id (before any model call); deltas wait in the channel. */
    let delivery: ReturnType<ReplyChannel['deliver']> | undefined;
    const startDelivery = (id: string): void => {
      if (delivery) return;
      runId = id;
      delivery = x.channel.deliver(gated, {
        runId: id,
        audience,
        onStage: (stage) => {
          x.timing.mark(stage);
        },
        ...(replyTo !== undefined ? { replyToEventId: replyTo } : {}),
        record: { sessionId: x.sessionId, eventIds: turn.eventIds, label: labelNow },
      });
    };
    let result: AgentResult;
    try {
      result = await x.run({
        onDelta: (d) => {
          if (d.type === 'text' && d.text !== '') x.timing.mark('first_token');
          deltas.push(d);
        },
        onRunStarted: startDelivery,
      });
    } finally {
      deltas.close();
    }
    x.onRun(result.runId);
    if (!delivery && result.runId !== '') startDelivery(result.runId);
    const sent = delivery
      ? await delivery
      : ({ ok: false, error: { code: 'not_started', message: 'the run did not start' } } as const);
    const at = deps.clock.now().toISOString();
    const said = sent.ok ? sent.value.deliveredText : '';
    x.timing.mark('finished');
    // One line per streamed reply: where the time between their last word and her voice went.
    deps.logger.info(
      {
        run_id: result.runId,
        lane: turn.lane,
        source: turn.source,
        delivered: said.trim() !== '',
        interrupted: sent.ok && sent.value.interrupted,
        ...x.timing.fields(),
      },
      'voice reply timing',
    );
    if (!sent.ok || said.trim() === '') {
      const reason = stopped ?? (sent.ok ? (result.error ?? result.outcome) : sent.error.code);
      trace(result.runId, {
        delivery: {
          status: stopped !== undefined || !sent.ok ? 'held' : 'not_sent',
          ...(result.reply ? { text: result.reply.text } : {}),
          reason,
          at,
        },
      });
      if (stopped === 'superseded' || x.signal.aborted) return { status: 'aborted' };
      if (stopped !== undefined || (!sent.ok && sent.error.code !== 'empty')) {
        notify({ type: 'reply_held', runId: result.runId, lane: turn.lane, reason });
        return { status: 'no_reply' };
      }
      if (result.outcome === 'replied' || result.outcome === 'no_reply')
        return { status: 'no_reply' };
      notify({ type: 'run_failed', lane: turn.lane, error: result.error ?? result.outcome });
      return { status: 'failed', error: result.error ?? result.outcome };
    }
    if (stopped !== undefined)
      notify({ type: 'reply_held', runId: result.runId, lane: turn.lane, reason: stopped });
    trace(result.runId, {
      guard: { decision: audience.kind === 'public' ? 'passed' : 'not_public' },
      delivery: {
        status: sent.value.queued === true ? 'queued' : 'delivered',
        text: said,
        ...(sent.value.interrupted || stopped !== undefined
          ? { reason: stopped ?? 'interrupted' }
          : {}),
        ...(sent.value.messageId !== '' ? { platformMessageIds: [sent.value.messageId] } : {}),
        at,
      },
    });
    if (sent.value.queued !== true) {
      const out: YukiOutput = {
        runId: result.runId,
        channel: turn.lane,
        audience,
        text: said,
        ...(result.reply?.mood !== undefined ? { mood: result.reply.mood } : {}),
        record: { sessionId: x.sessionId, label: labelNow(), eventIds: turn.eventIds },
      };
      const messageId = recordDelivered(out, {
        platformMessageIds: sent.value.messageId !== '' ? [sent.value.messageId] : [],
      });
      if (messageId !== undefined) turn.delivered = { messageId, text: said };
    }
    if (result.outcome === 'replied' && x.stalePromiseIds.length > 0)
      deps.markPromisesAsked?.(x.stalePromiseIds);
    afterDelivered(result, turn.delivered?.messageId, turn.lane, labelNow());
    if (x.inner !== undefined && result.runId !== '')
      deps.noteInner?.({
        runId: result.runId,
        lane: turn.lane,
        visibility: labelNow(),
        reply: said,
        inner: x.inner,
      });
    return {
      status: 'replied',
      ...(turn.delivered ? { messageId: turn.delivered.messageId } : {}),
      deliveredText: said,
    };
  };

  const turnInput = async (
    turn: Turn,
    audience: Turn['visibility'],
    taint: ReturnType<typeof createTaint>,
    signal: AbortSignal,
  ): Promise<TurnInput | undefined> => {
    const person = turn.person;
    switch (turn.kind) {
      case 'message': {
        if (!person) return undefined;
        const attachments = await deps.perception.prepare({
          events: turn.events,
          audience,
          taint,
          signal,
        });
        const last = turn.events.at(-1);
        return {
          kind: 'message',
          speaker: person,
          text: turn.room ? roomText(turn) : turn.text,
          at: last ? new Date(last.ts) : deps.clock.now(),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
      }
      case 'proactive': {
        const p = turn.proactive;
        if (!person || !p) return undefined;
        return {
          kind: 'proactive',
          person,
          origin: p.origin,
          reasons: p.reasons,
          ...(p.drafts.length > 0 ? { drafts: p.drafts } : {}),
          ...(p.late ? { late: true } : {}),
          ...(p.outreach && p.outreach.length > 0 ? { outreach: p.outreach } : {}),
        };
      }
      case 'enrichment':
        return {
          kind: 'job',
          job: 'enrichment',
          instruction:
            'You finished looking something up for this conversation. If it adds something, continue naturally; ' +
            `otherwise write nothing.\n${dataBlock('tool', { kind: 'enrichment' }, turn.enrichment?.summary ?? turn.text)}`,
          ...(person ? { person } : {}),
        };
    }
  };

  return {
    async run(turn, signal) {
      // A streamed (spoken) reply is timed from the end of the person's speech (their last message).
      const timing =
        turn.policy?.stream === true
          ? createReplyTiming({ clock: deps.clock, startMs: turnStartMs(turn, deps.clock.nowMs()) })
          : undefined;
      timing?.mark('received');
      const session = deps.sessions.current(turn.lane);
      const stored = storeIncoming(turn, session.id);

      if (!turn.respond) {
        if (turn.budgetApology === true) {
          await deliver(turn, '', BUDGET_APOLOGY, turn.visibility, turn.visibility, session.id);
        }
        return { status: 'context_only' };
      }

      // A proactive turn is written for its recipient only.
      const audience =
        turn.kind === 'proactive' && turn.person ? privateTo(turn.person.id) : turn.visibility;
      const taint = createTaint(turn.kind === 'proactive' ? turn.visibility : audience);
      const stopTyping = deps.sink.typing(turn.lane);
      try {
        // Leaving or not: DM message turns only, started now so it runs alongside perception.
        const closingCheck =
          turn.kind === 'message' && turn.source === 'discord_dm'
            ? classifyClosing(turn, audience, signal)
            : undefined;
        const input = await turnInput(turn, audience, taint, signal);
        if (!input) return { status: 'failed', error: 'turn without a person' };
        // Comprehension: read the message against the State (private turns that need it). It
        // starts now, beside the room check, the turn's vector and the closing check, and has a
        // hard time limit: past it the reply is written without it.
        const missed = takeMissed(turn.lane);
        const stateInput = {
          ...(missed ? { missed } : {}),
          audience,
          taint,
          lane: turn.lane,
          sessionId: session.id,
          front: frontOf(turn.source),
          mode: deps.mode(),
          foreground: true,
          turn: input,
          excludeMessageIds: stored,
        };
        const pre =
          deps.comprehender &&
          input.kind === 'message' &&
          shouldComprehend({ audience, text: input.text })
            ? deps.builder.state(stateInput)
            : undefined;
        const comprehensionRun =
          pre && deps.comprehender && input.kind === 'message'
            ? comprehendWithin(
                deps.comprehender,
                deps.comprehender.timeoutMs ?? 1800,
                signal,
                {
                  text: input.text,
                  speakerName: input.speaker.name,
                  now: deps.clock.now(),
                  tz: deps.comprehender.timezone,
                  state: pre.state.text,
                  stateIds: pre.state.items.map((i) => i.id),
                  recent: deps.messages
                    .listChannel(turn.lane, audience, { limit: 8 })
                    .filter((m) => !stored.includes(m.id))
                    .map((m) => `${m.role === 'yuki' ? 'You' : 'Them'}: ${m.text.slice(0, 300)}`),
                  origin: 'utility',
                },
                deps.clock,
              )
            : undefined;
        // Her thinking before she answers: whether to use a tool first (beside the context
        // building, with a time limit; past it, or on any failure, she answers without).
        let preActs: Promise<readonly PreActCall[]> | undefined;
        const pa = deps.preAct;
        if (pa && turn.kind === 'message' && input.kind === 'message') {
          const tools = pa.definitions(deps.toolsFor?.(turn, audience));
          if (tools.length > 0) {
            const decided = pa.actor
              .decide(
                {
                  said: turn.room ? turn.text : input.text,
                  speakerName: input.speaker.name,
                  recent: deps.messages
                    .listChannel(turn.lane, audience, { limit: 6 })
                    .filter((m) => !stored.includes(m.id))
                    .map((m) => `${m.role === 'yuki' ? 'You' : 'Them'}: ${m.text.slice(0, 300)}`),
                  tools,
                  maxCalls: pa.maxCalls,
                },
                signal,
              )
              .then((r) => {
                if (!r.ok) {
                  deps.logger.warn({ lane: turn.lane, code: r.error.code }, 'pre-act step failed');
                  return [];
                }
                return r.value;
              });
            let timer: ReturnType<typeof deps.clock.setTimeout> | undefined;
            preActs = Promise.race([
              decided,
              new Promise<readonly PreActCall[]>((resolve) => {
                timer = deps.clock.setTimeout(
                  () => {
                    deps.logger.info(
                      { lane: turn.lane },
                      'pre-act step timed out: answering without',
                    );
                    resolve([]);
                    // A spoken reply waits less: talk cannot pause for long.
                  },
                  turn.policy?.stream === true ? Math.min(pa.timeoutMs, 1500) : pa.timeoutMs,
                );
              }),
            ]).finally(() => {
              if (timer !== undefined) deps.clock.clearTimeout(timer);
              timing?.mark('pre_act');
            });
            timing?.preActStarted();
          }
        }
        // A room turn on a topic: a cheap check decides whether she has something to add.
        if (turn.room?.trigger === 'topic' && deps.roomCheck) {
          const join = await deps.roomCheck(turn.text);
          if (!join) {
            deps.logger.info({ lane: turn.lane }, 'room turn skipped: nothing to add');
            return { status: 'no_reply' };
          }
        }
        // The turn as a vector for semantic recall; words only when it is not available.
        const queryVector =
          input.kind === 'message' && deps.embedQuery
            ? await deps.embedQuery(input.text)
            : undefined;
        const closing = closingCheck ? await closingCheck : undefined;
        // Built for the model that will be called; the client rebuilds for a smaller fallback.
        const modelLimit = deps.contextLimit?.();
        const buildInput = {
          ...stateInput,
          // A group turn's text carries notes about the room: the length guide reads the lines alone.
          ...(turn.room && turn.text !== '' ? { said: turn.text } : {}),
          ...(turn.room
            ? { participants: turn.room.participants }
            : audience.kind === 'public' && turn.person
              ? { participants: [turn.person] }
              : {}),
          ...(closing ? { closing: closing.verdict } : {}),
          ...(queryVector ? { queryVector } : {}),
          ...((m) => (m !== undefined ? { personaMode: m } : {}))(deps.personaModeFor?.(turn.lane)),
          ...((n) => (n && n.length > 0 ? { named: n } : {}))(
            input.kind === 'message' ? deps.presenceNamed?.(input.text) : undefined,
          ),
        };
        const read = comprehensionRun ? await comprehensionRun : undefined;
        if (read?.timedOut === true)
          deps.logger.info(
            { lane: turn.lane, timeout_ms: deps.comprehender?.timeoutMs ?? 1800 },
            'comprehension took too long: the reply goes on without it',
          );
        const comprehension = read?.value;
        const buildFor = (limit: number | undefined) =>
          deps.builder.build({
            ...buildInput,
            ...(pre ? { state: pre } : {}),
            ...(comprehension ? { comprehension } : {}),
            ...(limit !== undefined ? { maxTotalTokens: limit } : {}),
          });
        const built = buildFor(modelLimit);
        if (!built.ok) return { status: 'failed', error: built.error.message };
        timing?.mark('context_built');
        const contextTrace = {
          layers: built.value.layers,
          totalTokens: built.value.tokens.total,
          limitTokens: built.value.limitTokens,
          overBudget: built.value.overBudget,
        };
        // The State block as the model saw it (the full prompt is in the trace's model calls).
        const sb = built.value.state;
        const stateTrace = sb
          ? {
              state: {
                text: sb.text,
                tokens: sb.tokens,
                items: sb.items,
                leftOut: sb.leftOut,
                ...(turn.person ? { personId: turn.person.id } : {}),
                label: sb.label,
              },
            }
          : {};
        const turnTrace = describeTurn(turn, deps.clock.nowMs());
        // debug.rationale: ask for a private rationale; the agent splits it off into the trace.
        const finish = (m: LlmMessage[]): LlmMessage[] =>
          deps.rationale === true ? withRationaleInstruction(m) : m;
        const messages0 = finish(built.value.messages);
        const rebuildContext = (limit: number): LlmMessage[] => {
          const b = buildFor(limit);
          return b.ok ? finish(b.value.messages) : messages0;
        };

        const person = turn.person;
        const origin: CallOrigin =
          person?.id === deps.ownerId &&
          (turn.source === 'discord_dm' || turn.source === 'web_chat')
            ? 'owner_dm'
            : 'chat';
        /** The thinking step's tools run once: in the first run of the turn, not in a rewrite. */
        const takePreActs = (): { preActs?: Promise<readonly PreActCall[]> } => {
          const p = preActs;
          preActs = undefined;
          return p ? { preActs: p } : {};
        };
        const runAgent = (
          purpose: string,
          messages: LlmMessage[],
          rebuild: (limit: number) => LlmMessage[] = rebuildContext,
          stream?: { onDelta: (d: ReplyDelta) => void; onRunStarted: (id: string) => void },
        ) =>
          deps.agent.run({
            ...(stream ?? {}),
            ...takePreActs(),
            kind: turn.kind === 'proactive' ? 'proactive' : 'chat',
            role: 'chat',
            origin,
            purpose,
            messages,
            contextLimit: built.value.limitTokens,
            rebuildContext: rebuild,
            ...(turn.source === 'web_chat' ? { excludeTools: WEB_CHAT_EXCLUDED_TOOLS } : {}),
            ...((only) => (only ? { onlyTools: only } : {}))(deps.toolsFor?.(turn, audience)),
            // The promise check and a mood label never change the reply: they run after it went out.
            deferPromiseCheck: true,
            deferMood: true,
            // The mood label reads her reply as an answer to this.
            ...(turn.kind !== 'proactive' && turn.text !== '' ? { said: turn.text } : {}),
            ...(deps.onToolCall
              ? {
                  onToolCall: (name: string) => {
                    deps.onToolCall?.(turn.lane, name);
                  },
                }
              : {}),
            context: {
              audience,
              taint,
              lane: turn.lane,
              // A room turn of several people (or of nobody) has no author to act for.
              ...(turn.kind === 'message' && person && turn.room?.mixed !== true
                ? { turnAuthor: person }
                : {}),
              ...(person ? { subject: person } : {}),
            },
            signal,
          });
        // A lane whose sense streams (the talk page, voice): the reply goes out as it is written.
        const replyChannel = turn.policy?.stream === true ? turn.reply : undefined;
        if (replyChannel && timing)
          return await streamTurn({
            turn,
            channel: replyChannel,
            audience,
            taint,
            sessionId: session.id,
            run: (stream) =>
              runAgent(
                turn.kind === 'message' ? 'reply' : turn.kind,
                messages0,
                rebuildContext,
                stream,
              ),
            onRun: (runId) => {
              trace(runId, {
                turn: turnTrace,
                context: contextTrace,
                ...stateTrace,
                ...(closing ? { closing: closing.trace } : {}),
              });
            },
            inner: built.value.inner,
            stalePromiseIds: built.value.included.stalePromiseIds,
            signal,
            timing,
          });
        let result = await runAgent(turn.kind === 'message' ? 'reply' : turn.kind, messages0);
        // She was told to ask about these stale promises: not again for a while.
        const stale = built.value.included.stalePromiseIds;
        if (result.outcome === 'replied' && stale.length > 0) deps.markPromisesAsked?.(stale);
        trace(result.runId, {
          turn: turnTrace,
          context: contextTrace,
          ...stateTrace,
          ...(closing ? { closing: closing.trace } : {}),
        });

        // Repetition guard: a near-copy of the previous reply in the lane is regenerated once.
        const threshold = deps.repetitionThreshold ?? 1;
        const draft = result.outcome === 'replied' ? result.reply : undefined;
        const previous =
          draft && threshold < 1
            ? deps.messages.listChannel(turn.lane, audience, { limit: 1, roles: ['yuki'] })[0]
            : undefined;
        if (draft && previous) {
          const similarity = replySimilarity(draft.text, previous.text);
          const rounded = Math.round(similarity * 1000) / 1000;
          if (similarity <= threshold)
            trace(result.runId, {
              repetition: { similarity: rounded, threshold, regenerated: false },
            });
          if (similarity > threshold) {
            deps.logger.info(
              {
                run_id: result.runId,
                lane: turn.lane,
                similarity: Math.round(similarity * 100) / 100,
              },
              'reply repeats the previous one; regenerating once',
            );
            const first = result;
            const note: LlmMessage[] = [
              { role: 'assistant', content: draft.text },
              {
                role: 'user',
                content:
                  '[system check] This draft is almost the same as your previous reply in this conversation. ' +
                  'Answer again in different words. Write only the new reply.',
              },
            ];
            const retry = await runAgent('reply_rephrase', [...messages0, ...note], (limit) => [
              ...rebuildContext(limit),
              ...note,
            ]);
            const replaced = retry.outcome === 'replied' && retry.reply !== undefined;
            trace(first.runId, {
              repetition: {
                similarity: rounded,
                threshold,
                regenerated: true,
                rephraseRunId: retry.runId,
              },
              ...(replaced
                ? {
                    delivery: {
                      status: 'not_sent' as const,
                      text: draft.text,
                      reason: 'replaced by the rephrase',
                      at: deps.clock.now().toISOString(),
                    },
                  }
                : {}),
            });
            trace(retry.runId, {
              turn: turnTrace,
              context: contextTrace,
              ...stateTrace,
              repetition: {
                similarity: rounded,
                threshold,
                regenerated: true,
                rephraseOf: first.runId,
              },
            });
            if (replaced) result = retry;
            else
              deps.logger.warn(
                { run_id: retry.runId, outcome: retry.outcome },
                'rephrase failed; sending the first draft',
              );
          }
        }

        // Length check: a reply far longer than the moment needs is written again once, shorter.
        const longDraft = result.outcome === 'replied' ? result.reply : undefined;
        const limit = longDraft ? lengthLimit(turn, deps.length) : undefined;
        if (longDraft && limit !== undefined) {
          const chars = longDraft.text.length;
          if (chars <= limit) trace(result.runId, { length: { chars, limit, regenerated: false } });
          else {
            deps.logger.info(
              { run_id: result.runId, lane: turn.lane, chars, limit },
              'reply too long; writing it again shorter',
            );
            const first = result;
            const note: LlmMessage[] = [
              { role: 'assistant', content: longDraft.text },
              { role: 'user', content: shortenNote(turn.kind === 'proactive') },
            ];
            const retry = await runAgent(
              turn.kind === 'proactive' ? 'proactive_shorten' : 'reply_shorten',
              [...messages0, ...note],
              (l) => [...rebuildContext(l), ...note],
            );
            const shorter =
              retry.outcome === 'replied' &&
              retry.reply !== undefined &&
              retry.reply.text.length < chars;
            const retryChars = retry.reply?.text.length;
            const at = deps.clock.now().toISOString();
            trace(first.runId, {
              length: {
                chars,
                limit,
                regenerated: true,
                kept: shorter ? 'shorter' : 'first',
                shortenRunId: retry.runId,
                ...(retryChars !== undefined ? { retryChars } : {}),
              },
              ...(shorter
                ? {
                    delivery: {
                      status: 'not_sent' as const,
                      text: longDraft.text,
                      reason: 'replaced by the shorter version',
                      at,
                    },
                  }
                : {}),
            });
            trace(retry.runId, {
              turn: turnTrace,
              context: contextTrace,
              ...stateTrace,
              length: {
                chars,
                limit,
                regenerated: true,
                kept: shorter ? 'shorter' : 'first',
                shortenOf: first.runId,
                ...(retryChars !== undefined ? { retryChars } : {}),
              },
              ...(!shorter && retry.reply
                ? {
                    delivery: {
                      status: 'not_sent' as const,
                      text: retry.reply.text,
                      reason: 'not shorter than the first draft',
                      at,
                    },
                  }
                : {}),
            });
            if (shorter) result = retry;
          }
        }

        // The output content filter, with the profile of this front (data the owner keeps).
        if (deps.contentFilter && result.outcome === 'replied' && result.reply) {
          const front = frontOf(turn.source);
          const first = await deps.contentFilter.check(result.reply.text, front);
          if (!first.ok) {
            const hit = first.hits[0] ?? { layer: 'blocklist' as const, category: 'blocked' };
            const say = (action: 'rewritten' | 'deflected' | 'held' | 'logged') => {
              notify({
                type: 'content_filter',
                runId: result.runId,
                lane: turn.lane,
                front,
                layer: hit.layer,
                rule: hit.category,
                action,
              });
              trace(result.runId, {
                contentFilter: first.hits.map((h) => ({
                  layer: h.layer,
                  category: h.category,
                  action,
                })),
              });
            };
            let action = first.action;
            if (action === 'rewrite') {
              // Told the category only, never the matched words.
              const note: LlmMessage[] = [
                { role: 'assistant', content: result.reply.text },
                {
                  role: 'user',
                  content: `[system check] This draft touches something you keep out of your messages (${first.hits.map((h) => h.category).join(', ')}). Answer again without it. Write only the new reply.`,
                },
              ];
              const retry = await runAgent('reply_filtered', [...messages0, ...note], (limit) => [
                ...rebuildContext(limit),
                ...note,
              ]);
              const again =
                retry.outcome === 'replied' && retry.reply
                  ? await deps.contentFilter.check(retry.reply.text, front)
                  : undefined;
              if (again?.ok === true && retry.reply) {
                say('rewritten');
                result = retry;
              } else action = 'deflect';
            }
            if (action === 'deflect') {
              say('deflected');
              result = {
                ...result,
                reply: { ...result.reply, text: deps.contentFilter.deflection() },
              };
            } else if (action === 'hold') {
              say('held');
              trace(result.runId, {
                delivery: {
                  status: 'held',
                  text: result.reply?.text ?? '',
                  reason: 'content filter',
                  at: deps.clock.now().toISOString(),
                },
              });
              notify({
                type: 'reply_held',
                runId: result.runId,
                lane: turn.lane,
                reason: 'content_filter',
              });
              return { status: 'no_reply' };
            } else if (action === 'log') say('logged');
          }
        }
        // A room reply never pulls the conversation into DMs.
        if (turn.room && result.outcome === 'replied' && result.reply) {
          const kept = withoutDmInvites(result.reply.text);
          if (kept !== result.reply.text)
            result = { ...result, reply: { ...result.reply, text: kept } };
          if (kept === '') return { status: 'no_reply' };
        }
        // Superseded by a newer message of the same person: nothing is sent.
        if (signal.aborted) {
          trace(result.runId, {
            delivery: {
              status: 'not_sent',
              reason: 'superseded',
              at: deps.clock.now().toISOString(),
            },
          });
          return { status: 'aborted' };
        }
        if (result.outcome !== 'replied' || !result.reply) {
          trace(result.runId, {
            delivery: {
              status: 'not_sent',
              reason: result.error ?? result.outcome,
              at: deps.clock.now().toISOString(),
            },
          });
          if (result.outcome === 'no_reply') return { status: 'no_reply' };
          notify({
            type: 'run_failed',
            lane: turn.lane,
            error: result.error ?? result.outcome,
          });
          return { status: 'failed', error: result.error ?? result.outcome };
        }

        // The reply carries the run's taint: it may only go where that taint may flow.
        const label = taint.current();
        if (!label.ok || !canSee(label.value, audience)) {
          trace(result.runId, {
            guard: {
              decision: 'held',
              reason: 'taint: the run read content this audience may not see',
            },
            delivery: {
              status: 'held',
              text: result.reply.text,
              reason: 'taint',
              at: deps.clock.now().toISOString(),
            },
          });
          notify({
            type: 'reply_held',
            runId: result.runId,
            lane: turn.lane,
            reason: 'taint',
          });
          return { status: 'no_reply' };
        }
        const stricter = joinTaint(audience, label.value);
        // Expressions are added by code.
        const expressed = deps.expressions?.apply({
          lane: turn.lane,
          text: result.reply.text,
          mood: result.reply.mood,
        });
        if (expressed) trace(result.runId, { expression: expressed.trace });
        // From here on a newer message no longer supersedes this turn.
        turn.delivering = true;
        const sent = await deliver(
          turn,
          result.runId,
          expressed?.text ?? result.reply.text,
          audience,
          stricter.ok ? stricter.value : audience,
          session.id,
          result.reply.mood,
          expressed?.expression,
        );
        if (sent)
          afterDelivered(
            result,
            turn.delivered?.messageId,
            turn.lane,
            stricter.ok ? stricter.value : audience,
          );
        if (sent && built.value.inner !== undefined && result.runId !== '')
          deps.noteInner?.({
            runId: result.runId,
            lane: turn.lane,
            visibility: stricter.ok ? stricter.value : audience,
            reply: result.reply.text,
            inner: built.value.inner,
          });
        if (sent && expressed)
          deps.expressions?.announce({
            runId: result.runId,
            lane: turn.lane,
            visibility: stricter.ok ? stricter.value : audience,
            reply: expressed,
          });
        return { status: sent ? 'replied' : 'no_reply' } satisfies TurnOutcome;
      } catch (e) {
        const error = toError(e).message;
        deps.logger.error({ err: toError(e), lane: turn.lane }, 'turn crashed');
        notify({ type: 'run_failed', lane: turn.lane, error });
        return { status: 'failed', error };
      } finally {
        stopTyping();
      }
    },
  };
}

/** A room turn as she reads it: every speaker's lines and how to take part. */
function roomText(turn: Turn): string {
  const room = turn.room;
  if (!room) return turn.text;
  const who = room.participants.map((p) => p.name).join(', ');
  const lines =
    turn.text !== ''
      ? turn.text
      : room.trigger === 'lull'
        ? '(The conversation went quiet.)'
        : '(No new messages.)';
  return [
    lines,
    '',
    `[Group conversation in this channel${who !== '' ? `; in the room: ${who}` : ''}. ` +
      (room.trigger === 'mention'
        ? 'Someone spoke to you. '
        : room.trigger === 'question'
          ? 'A question to the room is still open. '
          : room.trigger === 'lull'
            ? 'The room went quiet: add something only if you really have something; otherwise write nothing. '
            : room.trigger === 'silence'
              ? 'Nobody has written here for a while: you may start something of your own (something from your day, a question, a find), to the room; or write nothing. '
              : room.trigger === 'continuation'
                ? 'Your last message here got no answer yet: follow up once, lightly, or take a new angle on it; never repeat it. '
                : 'You may join in if you have something real to add; otherwise write nothing. ') +
      'Reply to the room, not to one message; you may address several people, and you do not need to answer everything. ' +
      'Stay in this channel: never suggest moving to DMs or a thread.' +
      (room.fairness !== undefined
        ? ' You have been answering one person a lot: turn to the room or someone else.'
        : '') +
      ']',
  ].join('\n');
}

/**
 * The most characters a reply of this turn may have before it is written again shorter:
 * for a message, `ratio` times what the person wrote and at least `minChars`; for a message
 * she starts herself, `proactiveMaxChars`. Undefined: no check for this turn.
 */
export function lengthLimit(
  turn: Pick<Turn, 'kind' | 'text'>,
  cfg: TurnRunnerDeps['length'],
): number | undefined {
  if (!cfg) return undefined;
  if (turn.kind === 'message')
    return cfg.ratio > 0
      ? Math.max(cfg.minChars, Math.round(cfg.ratio * messageLength(turn.text)))
      : undefined;
  if (turn.kind === 'proactive')
    return cfg.proactiveMaxChars > 0 ? cfg.proactiveMaxChars : undefined;
  return undefined;
}

/** The note sent with the one retry of an over-long draft. */
function shortenNote(proactive: boolean): string {
  return (
    '[system check] This draft is much longer than this moment needs. Say it again shorter, in your own words: ' +
    (proactive
      ? 'a message you start yourself is at most two short paragraphs; keep only what matters most. '
      : 'keep only what matters most and match the length of what they wrote. ') +
    'Write only the new message.'
  );
}

/**
 * Tools never offered on the talk page: the web server holds a token that writes there as the
 * owner, so a stolen web session must not reach her shell or her user tools.
 */
export const WEB_CHAT_EXCLUDED_TOOLS = ['shell', 'run_user_tool', 'tools_reload'] as const;

function frontOf(source: FrontSource): FrontSource {
  return source === 'internal' ? 'discord_dm' : source;
}

/** When a turn's input ended: its last message's time, else when the turn was formed, else now. */
function turnStartMs(turn: Turn, nowMs: number): number {
  const last = turn.events.at(-1);
  const ms = last ? Date.parse(last.ts) : Number.NaN;
  if (Number.isFinite(ms)) return ms;
  return Number.isFinite(turn.tsMs) ? turn.tsMs : nowMs;
}

/** Why the orchestrator ran this turn, for the trace. */
function describeTurn(turn: Turn, nowMs: number): NonNullable<RunTrace['turn']> {
  const reason =
    turn.kind === 'proactive'
      ? `proactive (${turn.proactive?.origin ?? '?'}): approved by the proactive rules`
      : turn.kind === 'enrichment'
        ? 'enrichment: a sub-task finished'
        : turn.source === 'discord_dm'
          ? 'DM: always answered'
          : turn.source === 'web_chat'
            ? 'talk page: always answered'
            : turn.addressed
              ? 'channel: addressed (mention, reply to Yuki, or require_mention: false)'
              : 'channel: not addressed';
  return {
    id: turn.id,
    kind: turn.kind,
    source: turn.source,
    addressed: turn.addressed,
    priority: turn.basePriority,
    events: turn.eventIds.length,
    waitedMs: Math.max(0, nowMs - turn.tsMs),
    reason,
    ...(turn.person ? { person: turn.person.id } : {}),
    ...(turn.proactive
      ? {
          proactive: {
            origin: turn.proactive.origin,
            reasons: turn.proactive.reasons,
            late: turn.proactive.late,
          },
        }
      : {}),
  };
}

/** Append the rationale instruction to the system message, after the cached core. */
function withRationaleInstruction(messages: LlmMessage[]): LlmMessage[] {
  const [first, ...rest] = messages;
  if (first?.role !== 'system') return messages;
  const content =
    typeof first.content === 'string'
      ? [{ type: 'text' as const, text: first.content }]
      : first.content;
  return [
    { role: 'system', content: [...content, { type: 'text', text: RATIONALE_INSTRUCTION }] },
    ...rest,
  ];
}
