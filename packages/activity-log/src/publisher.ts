import { formatHhMm, redactSecrets, toError, type Clock, type Logger } from '@yuki/kernel';
import type { ActivityLogEntry, ActivityLogRepository } from '@yuki/memory';
import { isAlertEntry } from './entries.js';

/** Send one message (≤ the Discord limit) to a channel; rejects on failure. */
export type ActivityLogSend = (channelId: string, text: string) => Promise<void>;

/** Dependencies of {@link createNaploPublisher}. */
export type ActivityLogPublisherDeps = {
  repo: Pick<ActivityLogRepository, 'after' | 'lastId' | 'cursor' | 'setCursor'>;
  send: ActivityLogSend;
  clock: Clock;
  logger: Logger;
  timezone: string;
  logChannelId: string;
  /** Alerts also go here, soon after they happen. */
  alertsChannelId?: string;
  /** Batch interval of the activity log channel. */
  flushIntervalMs: number;
  /** Largest message, at most 2000 (Discord). */
  maxChars: number;
  /** Delay before alerts go to the alerts channel (coalesces bursts). */
  alertDelayMs?: number;
  /** Called before each activity log batch, e.g. to store the tool and cost summaries. */
  beforeFlush?: () => void;
};

/** The activity log publisher. */
export interface ActivityLogPublisher {
  start(): void;
  /** Stop the timers and deliver what is pending, best effort. */
  stop(): Promise<void>;
  /** Deliver pending entries now (both targets). */
  flush(): Promise<void>;
  /** An alert was stored: deliver it to the alerts channel shortly. */
  alertSoon(): void;
}

/** Most entries read per delivery round. */
const BATCH_ENTRIES = 500;
const DEFAULT_ALERT_DELAY_MS = 5_000;

/** A line as posted: local time, text, viewer link; secrets masked, mentions defused. */
export function activityLogLine(e: ActivityLogEntry, timezone: string): string {
  const text = `${formatHhMm(new Date(e.time), timezone)} ${e.text}${e.link !== null ? ` <${e.link}>` : ''}`;
  // Masked again at the edge (stored entries are masked already) and no pings.
  return redactSecrets(text).replace(/@/g, '@​');
}

/**
 * Pack lines into messages of at most `maxChars`, in order. A line longer
 * than the limit is split into pieces. Each message carries the id of the
 * last entry it completes (undefined when it ends inside a split line).
 */
export function packLines(
  lines: readonly { id: number; text: string }[],
  maxChars: number,
): { text: string; lastId: number | undefined }[] {
  const out: { text: string; lastId: number | undefined }[] = [];
  let cur = '';
  let curLast: number | undefined;
  const push = (): void => {
    if (cur !== '') out.push({ text: cur, lastId: curLast });
    cur = '';
    curLast = undefined;
  };
  for (const l of lines) {
    if (l.text.length > maxChars) {
      push();
      for (let i = 0; i < l.text.length; i += maxChars) {
        const piece = l.text.slice(i, i + maxChars);
        const last = i + maxChars >= l.text.length;
        out.push({ text: piece, lastId: last ? l.id : undefined });
      }
      continue;
    }
    const next = cur === '' ? l.text : `${cur}\n${l.text}`;
    if (next.length > maxChars) {
      push();
      cur = l.text;
    } else cur = next;
    curLast = l.id;
  }
  push();
  return out;
}

/**
 * Deliver stored activity log entries to the Discord activity log channel in batches every
 * flush interval, and alerts to the alerts channel within seconds. Delivery
 * resumes from a stored cursor per target, so nothing is lost or resent
 * across restarts; on the first start the cursor begins at the newest entry.
 * A failed send keeps the entries for the next round.
 */
export function createNaploPublisher(deps: ActivityLogPublisherDeps): ActivityLogPublisher {
  const maxChars = Math.min(deps.maxChars, 2000);
  let timer: ReturnType<Clock['setTimeout']> | undefined;
  let alertTimer: ReturnType<Clock['setTimeout']> | undefined;
  let running = false;
  let busy: Promise<void> = Promise.resolve();

  const deliver = async (
    target: 'activity_log' | 'alerts',
    channelId: string,
    pick: (e: ActivityLogEntry) => boolean,
  ): Promise<void> => {
    const stored = deps.repo.cursor(target);
    if (stored === undefined) {
      deps.repo.setCursor(target, deps.repo.lastId());
      return;
    }
    let cursor: number = stored;
    for (;;) {
      const entries = deps.repo.after(cursor, BATCH_ENTRIES);
      if (entries.length === 0) return;
      const lastSeen: number = entries.at(-1)?.id ?? cursor;
      const lines = entries.filter(pick).map((e) => ({
        id: e.id,
        text: activityLogLine(e, deps.timezone),
      }));
      for (const m of packLines(lines, maxChars)) {
        try {
          await deps.send(channelId, m.text);
        } catch (e) {
          deps.logger.warn(
            { err: toError(e), target },
            'activity log delivery failed; retrying later',
          );
          return;
        }
        if (m.lastId !== undefined) {
          cursor = m.lastId;
          deps.repo.setCursor(target, cursor);
        }
      }
      // Entries this target skips (non-alerts for the alerts channel) count as delivered.
      cursor = lastSeen;
      deps.repo.setCursor(target, cursor);
      if (entries.length < BATCH_ENTRIES) return;
    }
  };

  const run = (what: 'all' | 'alerts'): Promise<void> => {
    busy = busy.then(async () => {
      if (what === 'all') {
        try {
          deps.beforeFlush?.();
        } catch (e) {
          deps.logger.warn({ err: toError(e) }, 'activity log summaries failed');
        }
        await deliver('activity_log', deps.logChannelId, () => true);
      }
      if (deps.alertsChannelId !== undefined)
        await deliver('alerts', deps.alertsChannelId, (e) => isAlertEntry(e));
    });
    return busy;
  };

  const schedule = (): void => {
    timer = deps.clock.setTimeout(() => {
      void run('all').finally(() => {
        if (running) schedule();
      });
    }, deps.flushIntervalMs);
  };

  return {
    start() {
      if (running) return;
      running = true;
      // Initialize the cursors (first start: from now on) without sending anything.
      void run('all');
      schedule();
    },
    async stop() {
      running = false;
      if (timer !== undefined) deps.clock.clearTimeout(timer);
      if (alertTimer !== undefined) deps.clock.clearTimeout(alertTimer);
      timer = undefined;
      alertTimer = undefined;
      await run('all');
    },
    flush() {
      return run('all');
    },
    alertSoon() {
      if (deps.alertsChannelId === undefined || alertTimer !== undefined || !running) return;
      alertTimer = deps.clock.setTimeout(() => {
        alertTimer = undefined;
        void run('alerts');
      }, deps.alertDelayMs ?? DEFAULT_ALERT_DELAY_MS);
    },
  };
}
