import type { EventId } from '@yuki/kernel';
import type { YukiEvent } from './schema.js';

/** Lifecycle status of a stored event. */
export const EVENT_STATUSES = [
  'received',
  'dispatched',
  'done',
  'failed',
  'ignored_not_allowed',
  'expired',
  'dropped',
] as const;
/** Status of a stored event. */
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** Statuses after which an event is never delivered again. */
export const TERMINAL_STATUSES: ReadonlySet<EventStatus> = new Set([
  'done',
  'failed',
  'ignored_not_allowed',
  'expired',
  'dropped',
]);

/** True when an event in `status` will not be replayed. */
export function isTerminal(status: EventStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/** A stored event with its status. */
export type StoredEvent = { event: YukiEvent; status: EventStatus; statusReason: string | null };

/**
 * Write-ahead persistence for the event bus. The SQLite
 * implementation lives in `@yuki/memory`; {@link createInMemoryEventStore} is for tests.
 */
export interface EventStore {
  /** Store a new event with status `received`. Returns false if the id already exists. */
  append(event: YukiEvent): boolean;
  /** Read one stored event. */
  get(id: EventId): StoredEvent | undefined;
  /** Change the status of an event. */
  setStatus(id: EventId, status: EventStatus, reason?: string): void;
  /** Events without a terminal status, ordered by `ts` then id. */
  listNonTerminal(): YukiEvent[];
}

/** An {@link EventStore} kept in memory. */
export function createInMemoryEventStore(): EventStore & { all(): StoredEvent[] } {
  const rows = new Map<EventId, StoredEvent>();
  return {
    append(event) {
      if (rows.has(event.id)) return false;
      rows.set(event.id, { event, status: 'received', statusReason: null });
      return true;
    },
    get: (id) => rows.get(id),
    setStatus(id, status, reason) {
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, status, statusReason: reason ?? null });
    },
    listNonTerminal: () =>
      [...rows.values()]
        .filter((r) => !isTerminal(r.status))
        .map((r) => r.event)
        .sort(compareEvents),
    all: () => [...rows.values()],
  };
}

/** Order events by timestamp, then by id (ULIDs sort by creation). */
export function compareEvents(a: YukiEvent, b: YukiEvent): number {
  const ta = Date.parse(a.ts);
  const tb = Date.parse(b.ts);
  if (ta !== tb) return ta - tb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
