import { z } from 'zod';
import { ok, type Clock, type Logger, type TimerHandle } from '@yuki/kernel';
import { visibilitySchema } from '@yuki/events';
import { MOODS } from '@yuki/persona';
import type { OutboxRepository, OutboxRow } from '@yuki/memory';
import type { Delivered, OutputError, TextSink, YukiOutput } from './sink.js';

/** Waits after the 1st, 2nd and 3rd failure; then {@link OUTBOX_REPEAT_MS}. */
export const OUTBOX_BACKOFF_MS = [5_000, 20_000, 60_000] as const;
/** Wait between later attempts. */
export const OUTBOX_REPEAT_MS = 120_000;
/** Give up this long after the first failure. */
export const OUTBOX_GIVE_UP_MS = 15 * 60_000;

/** Activity log notices of the outbox. */
export type OutboxNotice =
  | { type: 'delivery_queued'; channel: string; runId: string; reason: string }
  | { type: 'delivery_recovered'; channel: string; runId: string; attempts: number }
  | {
      type: 'delivery_failed';
      channel: string;
      runId: string;
      attempts: number;
      error: string;
    };

const payloadSchema = z.object({
  runId: z.string(),
  channel: z.string(),
  audience: visibilitySchema,
  text: z.string(),
  /** After a partial send: the text still to send (`text` stays whole for storing). */
  resend: z.string().optional(),
  mood: z.enum(MOODS).optional(),
  expression: z.string().optional(),
  replyToEventId: z.string().optional(),
  attachments: z.array(z.string()).max(4).optional(),
  record: z
    .object({
      sessionId: z.string(),
      label: visibilitySchema,
      eventIds: z.array(z.string()),
      proactive: z
        .object({
          origin: z.enum(['self', 'requested']),
          personId: z.string(),
          personName: z.string(),
        })
        .optional(),
    })
    .optional(),
});

/** A sink that never silently drops a reply. */
export interface Outbox extends TextSink {
  /** Arm delivery of what is still pending (after a restart too). */
  start(): void;
  stop(): void;
  /** Deliver what is due now; returns when nothing due is left. Tests and `start` use it. */
  flush(): Promise<void>;
}

/** Dependencies of {@link createOutbox}. */
export type OutboxDeps = {
  /** The platform sink (inside the output guard: held outputs never reach the outbox). */
  inner: TextSink;
  store: OutboxRepository;
  clock: Clock;
  logger: Logger;
  notify: (n: OutboxNotice) => void;
  /** A queued output was delivered later: store it, note it. */
  onDelivered: (out: YukiOutput, delivered: Delivered) => void;
  /** A queued output was given up on. */
  onFailed: (out: YukiOutput, error: string) => void;
};

/**
 * Wrap a sink with a persistent outbox. A transient failure queues the output
 * and retries with backoff (5 s, 20 s, 60 s, then every 2 min) until 15 min
 * after the first failure. Newer outputs to a lane with queued ones wait
 * behind them, so a lane's replies stay in order.
 */
export function createOutbox(deps: OutboxDeps): Outbox {
  const { store, clock, logger } = deps;
  let timer: TimerHandle | undefined;
  let flushing: Promise<void> | undefined;
  let running = false;

  const iso = (ms: number): string => new Date(ms).toISOString();

  const parse = (row: OutboxRow): { out: YukiOutput; resend?: string } | undefined => {
    const p = payloadSchema.safeParse(row.payload);
    if (!p.success) {
      logger.error({ outbox_id: row.id }, 'outbox payload invalid; giving up on it');
      store.markFailed(row.id, 'invalid payload');
      return undefined;
    }
    const d = p.data;
    const out: YukiOutput = {
      runId: d.runId,
      channel: d.channel,
      audience: d.audience,
      text: d.text,
      ...(d.mood !== undefined ? { mood: d.mood } : {}),
      ...(d.expression !== undefined ? { expression: d.expression } : {}),
      ...(d.replyToEventId !== undefined ? { replyToEventId: d.replyToEventId } : {}),
      ...(d.attachments !== undefined ? { attachments: d.attachments } : {}),
      ...(d.record !== undefined
        ? {
            record: {
              sessionId: d.record.sessionId,
              label: d.record.label,
              eventIds: d.record.eventIds,
              ...(d.record.proactive !== undefined ? { proactive: d.record.proactive } : {}),
            },
          }
        : {}),
    };
    return d.resend !== undefined ? { out, resend: d.resend } : { out };
  };

  /** The oldest pending row of every lane. */
  const heads = (): OutboxRow[] => {
    const seen = new Set<string>();
    const out: OutboxRow[] = [];
    for (const r of store.pending()) {
      if (seen.has(r.channel)) continue;
      seen.add(r.channel);
      out.push(r);
    }
    return out;
  };

  const arm = (): void => {
    if (!running) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    const next = heads()
      .map((h) => Date.parse(h.nextAt))
      .sort((a, b) => a - b)[0];
    if (next === undefined) return;
    timer = clock.setTimeout(
      () => {
        timer = undefined;
        void flush();
      },
      Math.max(0, next - clock.nowMs()),
    );
  };

  const nextDelay = (attempts: number): number =>
    OUTBOX_BACKOFF_MS[attempts - 1] ?? OUTBOX_REPEAT_MS;

  /** Try one row; true when the lane may continue with its next row. */
  const attempt = async (row: OutboxRow): Promise<boolean> => {
    const parsed = parse(row);
    if (!parsed) return true;
    const { out } = parsed;
    const r = await deps.inner.deliver(
      parsed.resend !== undefined ? { ...out, text: parsed.resend } : out,
    );
    if (r.ok) {
      store.markSent(row.id);
      const ids = [...row.sentIds, ...r.value.platformMessageIds];
      if (row.attempts > 0)
        deps.notify({
          type: 'delivery_recovered',
          channel: row.channel,
          runId: out.runId,
          attempts: row.attempts + 1,
        });
      deps.onDelivered(out, {
        platformMessageIds: ids,
        ...(r.value.attached !== undefined ? { attached: r.value.attached } : {}),
      });
      return true;
    }
    const e: OutputError = r.error;
    if (e.partial) {
      store.partial(row.id, [...row.sentIds, ...e.partial.platformMessageIds], {
        ...out,
        resend: e.partial.remainingText,
      });
    }
    const now = clock.nowMs();
    const firstFailed = row.firstFailedAt !== null ? Date.parse(row.firstFailedAt) : now;
    const attempts = row.attempts + 1;
    const nextAt = now + nextDelay(attempts);
    if (e.retryable !== true || nextAt - firstFailed > OUTBOX_GIVE_UP_MS) {
      giveUp(row, out, `${e.code}: ${e.message}`, attempts);
      return true;
    }
    store.retryLater(row.id, iso(nextAt), `${e.code}: ${e.message}`);
    logger.warn(
      { channel: row.channel, run_id: out.runId, attempts, retry_in_ms: nextAt - now },
      'outbox delivery failed; will retry',
    );
    return false;
  };

  const giveUp = (row: OutboxRow, out: YukiOutput, error: string, attempts: number): void => {
    store.markFailed(row.id, error);
    logger.error({ channel: row.channel, run_id: out.runId, attempts }, 'outbox gave up');
    deps.notify({
      type: 'delivery_failed',
      channel: row.channel,
      runId: out.runId,
      attempts,
      error,
    });
    deps.onFailed(out, error);
  };

  const flushOnce = async (): Promise<void> => {
    for (;;) {
      let progressed = false;
      for (const head of heads()) {
        if (Date.parse(head.nextAt) > clock.nowMs()) continue;
        if (await attempt(head)) progressed = true;
      }
      if (!progressed) return;
    }
  };

  const flush = async (): Promise<void> => {
    while (flushing) await flushing;
    flushing = flushOnce().finally(() => {
      flushing = undefined;
      arm();
    });
    await flushing;
  };

  const queue = (out: YukiOutput, failed?: OutputError): Delivered => {
    const now = clock.nowMs();
    const row = store.enqueue({
      channel: out.channel,
      payload: failed?.partial ? { ...out, resend: failed.partial.remainingText } : out,
      nextAt: iso(failed ? now + nextDelay(1) : now),
      ...(failed ? { failed: { error: `${failed.code}: ${failed.message}` } } : {}),
    });
    if (failed?.partial) store.partial(row.id, failed.partial.platformMessageIds, row.payload);
    deps.notify({
      type: 'delivery_queued',
      channel: out.channel,
      runId: out.runId,
      reason: failed ? failed.code : 'behind_queued',
    });
    arm();
    return { platformMessageIds: [], queued: true };
  };

  return {
    kind: 'text',
    typing: (channel) => deps.inner.typing(channel),
    async deliver(out) {
      // Keep the lane's order: anything newer waits behind what is queued.
      if (store.hasPending(out.channel)) return ok(queue(out));
      const r = await deps.inner.deliver(out);
      if (r.ok || r.error.retryable !== true) return r;
      logger.warn({ channel: out.channel, run_id: out.runId }, 'delivery failed; queued in outbox');
      return ok(queue(out, r.error));
    },
    start() {
      running = true;
      arm();
    },
    stop() {
      running = false;
      if (timer !== undefined) clock.clearTimeout(timer);
      timer = undefined;
    },
    flush,
  };
}
