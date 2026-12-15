import {
  err,
  ok,
  toError,
  type AppError,
  type EventId,
  type Logger,
  type Result,
} from '@yuki/kernel';
import type { EventKind, YukiEvent } from './schema.js';
import { isTerminal, type EventStatus, type EventStore } from './store.js';
import { validateEvent, type EventValidationError } from './validate.js';

/**
 * What a handler did with an event. `deferred` means the consumer keeps the
 * event open and settles it later with {@link EventBus.settle} (for example
 * the orchestrator, once the turn has been answered).
 */
export type Disposition =
  | { status: Exclude<EventStatus, 'received' | 'dispatched' | 'failed'>; reason?: string }
  | { status: 'deferred' };

/** Context passed to handlers. */
export type HandlerContext = { replay: boolean };

/** An event handler. Returning nothing means `done`. Throwing marks the event `failed`. */
export type EventHandler = (
  event: YukiEvent,
  ctx: HandlerContext,
) => Promise<Disposition | undefined> | Disposition | undefined;

/** Options of a subscription. */
export type SubscribeOptions = {
  /** Only these kinds are delivered (default: all). */
  kinds?: readonly EventKind[];
  /** Receive non-terminal events on {@link EventBus.replay} (the orchestrator does). */
  replay?: boolean;
};

/** Why publishing failed. */
export type PublishError = EventValidationError | AppError<'event_duplicate_terminal'>;

/** What adapters see of the bus. */
export interface EventPublisher {
  /** Validate, persist (write-ahead) and dispatch an event. */
  publish(input: unknown): Result<YukiEvent, PublishError>;
}

/** In-process typed publish/subscribe with write-ahead persistence. */
export interface EventBus extends EventPublisher {
  /** Register a handler with its own FIFO queue. Returns an unsubscribe function. */
  subscribe(name: string, handler: EventHandler, opts?: SubscribeOptions): () => void;
  /** Deliver stored non-terminal events, in order, to replay subscribers. Returns their count. */
  replay(): Promise<number>;
  /** Set the final status of a deferred event. */
  settle(id: EventId, status: EventStatus, reason?: string): void;
  /** Resolve once every subscriber queue is empty and idle. */
  drain(): Promise<void>;
}

/** Dependencies of {@link createEventBus}. */
export type EventBusDeps = {
  store: EventStore;
  logger: Logger;
  /** How many processed ids each subscriber remembers for de-duplication. */
  dedupeWindow?: number;
};

type Delivery = { event: YukiEvent; replay: boolean };

type Subscriber = {
  name: string;
  handler: EventHandler;
  kinds: ReadonlySet<EventKind> | undefined;
  replay: boolean;
  queue: Delivery[];
  running: boolean;
  processed: Map<EventId, true>;
};

type Tracking = {
  remaining: number;
  failed: string[];
  deferred: boolean;
  explicit: { status: EventStatus; reason?: string } | undefined;
};

/** Create an {@link EventBus}. */
export function createEventBus(deps: EventBusDeps): EventBus {
  const { store, logger } = deps;
  const window = deps.dedupeWindow ?? 50_000;
  const subscribers: Subscriber[] = [];
  const tracking = new Map<EventId, Tracking>();
  const settledEarly = new Set<EventId>();
  let idleWaiters: (() => void)[] = [];

  const accepts = (s: Subscriber, e: YukiEvent): boolean => !s.kinds || s.kinds.has(e.kind);

  const isIdle = (): boolean => subscribers.every((s) => !s.running && s.queue.length === 0);

  const notifyIdle = (): void => {
    if (!isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  };

  const finish = (id: EventId): void => {
    const t = tracking.get(id);
    if (!t || t.remaining > 0) return;
    tracking.delete(id);
    if (settledEarly.delete(id)) return;
    if (t.failed.length > 0) {
      store.setStatus(id, 'failed', t.failed.join('; '));
    } else if (t.deferred) {
      store.setStatus(id, 'dispatched');
    } else if (t.explicit) {
      store.setStatus(id, t.explicit.status, t.explicit.reason);
    } else {
      store.setStatus(id, 'done');
    }
  };

  const remember = (s: Subscriber, id: EventId): void => {
    s.processed.set(id, true);
    if (s.processed.size > window) {
      const oldest = s.processed.keys().next();
      if (oldest.done !== true) s.processed.delete(oldest.value);
    }
  };

  const pump = async (s: Subscriber): Promise<void> => {
    if (s.running) return;
    s.running = true;
    try {
      for (let d = s.queue.shift(); d; d = s.queue.shift()) {
        const t = tracking.get(d.event.id);
        try {
          const result = await s.handler(d.event, { replay: d.replay });
          if (t && result) {
            if (result.status === 'deferred') t.deferred = true;
            else
              t.explicit ??= {
                status: result.status,
                ...(result.reason !== undefined ? { reason: result.reason } : {}),
              };
          }
        } catch (e) {
          const error = toError(e);
          logger.error(
            { err: error, event_id: d.event.id, subscriber: s.name },
            'event handler failed',
          );
          t?.failed.push(`${s.name}: ${error.message}`);
        }
        if (t) t.remaining -= 1;
        finish(d.event.id);
      }
    } finally {
      s.running = false;
      notifyIdle();
    }
  };

  const dispatch = (event: YukiEvent, replay: boolean): void => {
    const targets = subscribers.filter(
      (s) => accepts(s, event) && (!replay || s.replay) && !s.processed.has(event.id),
    );
    if (targets.length === 0) {
      if (!replay) store.setStatus(event.id, 'done', 'no subscriber');
      return;
    }
    const existing = tracking.get(event.id);
    const t: Tracking = existing ?? {
      remaining: 0,
      failed: [],
      deferred: false,
      explicit: undefined,
    };
    t.remaining += targets.length;
    tracking.set(event.id, t);
    for (const s of targets) {
      remember(s, event.id);
      s.queue.push({ event, replay });
      void pump(s);
    }
  };

  return {
    publish(input) {
      const v = validateEvent(input);
      if (!v.ok) {
        logger.warn({ issues: v.error.issues }, 'event rejected');
        return v;
      }
      const event = v.value;
      // Write-ahead: the event is stored before any handler runs.
      const isNew = store.append(event);
      if (!isNew) {
        const stored = store.get(event.id);
        if (stored && isTerminal(stored.status)) {
          return err({
            code: 'event_duplicate_terminal',
            message: `event ${event.id} was already processed (${stored.status})`,
          });
        }
      }
      dispatch(event, false);
      return ok(event);
    },

    subscribe(name, handler, opts = {}) {
      const s: Subscriber = {
        name,
        handler,
        kinds: opts.kinds ? new Set(opts.kinds) : undefined,
        replay: opts.replay ?? false,
        queue: [],
        running: false,
        processed: new Map(),
      };
      subscribers.push(s);
      return () => {
        const i = subscribers.indexOf(s);
        if (i >= 0) subscribers.splice(i, 1);
      };
    },

    async replay() {
      const pending = store.listNonTerminal();
      for (const event of pending) dispatch(event, true);
      await this.drain();
      return pending.length;
    },

    settle(id, status, reason) {
      if (tracking.has(id)) settledEarly.add(id);
      store.setStatus(id, status, reason);
    },

    drain() {
      if (isIdle()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.push(resolve);
      });
    },
  };
}
