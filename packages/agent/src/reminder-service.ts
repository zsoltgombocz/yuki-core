import { toError, type Clock, type Logger, type TimerHandle } from '@yuki/kernel';
import type { EventFactory, EventPublisher } from '@yuki/events';
import type { ReminderRecord, ReminderRepository } from '@yuki/memory';

/** A reminder delivered by the scheduler (activity log). */
export type ReminderNotice =
  | { type: 'reminder_fired'; id: string; origin: 'self' | 'requested'; late: boolean }
  | { type: 'reminder_failed'; id: string; error: string };

/** Fires due reminders as `proactive_request` events. */
export interface ReminderService {
  /** Deliver reminders missed during downtime, then arm the timer. */
  start(): void;
  /** Re-arm after reminders were created or cancelled. */
  refresh(): void;
  stop(): void;
}

/** A requested reminder this much past due at startup is marked late. */
const LATE_AFTER_MS = 60_000;
/** Longest single timer; longer waits re-check (Node timers overflow after ~24.8 days). */
const MAX_TIMER_MS = 6 * 3600_000;

/** Create the {@link ReminderService}. */
export function createReminderService(deps: {
  reminders: ReminderRepository;
  publisher: EventPublisher;
  events: EventFactory;
  clock: Clock;
  logger: Logger;
  notify: (n: ReminderNotice) => void;
}): ReminderService {
  let timer: TimerHandle | undefined;
  let running = false;

  const fire = (r: ReminderRecord, late: boolean): void => {
    try {
      const person = r.personId ?? r.requestedBy;
      if (person === null) throw new Error('reminder has no recipient');
      const res = deps.publisher.publish(
        deps.events.make({
          kind: 'proactive_request',
          source: 'internal',
          channel: 'internal:reminders',
          addressed: false,
          visibility: r.visibility,
          meta: {
            person,
            reason: r.note,
            origin: r.origin,
            ...(r.requestedBy !== null ? { requested_by: r.requestedBy } : {}),
            reminder_id: r.id,
            ...(late ? { late: true } : {}),
          },
        }),
      );
      if (!res.ok) throw new Error(res.error.message);
      deps.reminders.markDelivered(r.id);
      deps.notify({ type: 'reminder_fired', id: r.id, origin: r.origin, late });
    } catch (e) {
      const message = toError(e).message;
      deps.reminders.markFailed(r.id, message);
      deps.logger.error({ reminder_id: r.id, error: message }, 'reminder delivery failed');
      deps.notify({ type: 'reminder_failed', id: r.id, error: message });
    }
  };

  const tick = (): void => {
    timer = undefined;
    if (!running) return;
    const now = deps.clock.nowMs();
    const pending = deps.reminders.listPending();
    for (const r of pending) if (Date.parse(r.dueAt) <= now) fire(r, false);
    arm();
  };

  const arm = (): void => {
    if (timer !== undefined) deps.clock.clearTimeout(timer);
    timer = undefined;
    if (!running) return;
    const next = deps.reminders.listPending()[0];
    if (!next) return;
    const wait = Math.min(Math.max(0, Date.parse(next.dueAt) - deps.clock.nowMs()), MAX_TIMER_MS);
    timer = deps.clock.setTimeout(tick, wait);
  };

  return {
    start() {
      running = true;
      const now = deps.clock.nowMs();
      for (const r of deps.reminders.listPending()) {
        const due = Date.parse(r.dueAt);
        if (due > now) continue;
        // Missed during downtime: requested ones go out now with a "late" note;
        // self reminders follow the normal proactive rules.
        fire(r, r.origin === 'requested' && now - due > LATE_AFTER_MS);
      }
      arm();
    },
    refresh: arm,
    stop() {
      running = false;
      if (timer !== undefined) deps.clock.clearTimeout(timer);
      timer = undefined;
    },
  };
}
