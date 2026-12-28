import type { Clock, IdGenerator } from '@yuki/kernel';
import type { Db } from './db.js';

/** One paid request to an outside API that is not a language model. */
export type ApiCallInput = {
  runId?: string;
  /** The service, e.g. `x`. */
  service: string;
  /** The endpoint, without ids or query (e.g. `users/:id/mentions`). */
  endpoint: string;
  /** Resources the answer carried (what the service bills by). */
  items: number;
  /** Estimated cost in USD. */
  costUsd: number;
  ok: boolean;
  /** The HTTP status, when there was an answer. */
  status?: number;
  latencyMs: number;
};

/**
 * The `api_calls` table: every paid request to an outside API with its
 * estimated cost. The daily budget counts these together with the model calls
 * (`LlmCallRepository.spendSince`); a service may keep a monthly cap of its own.
 */
export interface ApiCallRepository {
  /** Record one request. */
  record(call: ApiCallInput): string;
  /** Estimated spend of one service since `sinceMs` (epoch ms). */
  spentSince(service: string, sinceMs: number): number;
  /** Requests of one service since `sinceMs`. */
  countSince(service: string, sinceMs: number): number;
}

/** Create the SQLite {@link ApiCallRepository}. */
export function createApiCallRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ApiCallRepository {
  const insert = db.prepare(
    `INSERT INTO api_calls (id, run_id, service, endpoint, items, cost_usd, ok, status, latency_ms, ts, ts_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return {
    record(c) {
      const id = deps.ids();
      const now = deps.clock.now();
      insert.run(
        id,
        c.runId ?? null,
        c.service,
        c.endpoint,
        Math.max(0, Math.trunc(c.items)),
        Math.max(0, c.costUsd),
        c.ok ? 1 : 0,
        c.status ?? null,
        Math.max(0, Math.trunc(c.latencyMs)),
        now.toISOString(),
        now.getTime(),
      );
      return id;
    },
    spentSince(service, sinceMs) {
      return (
        db
          .prepare<[string, number], { cost: number | null }>(
            'SELECT sum(cost_usd) AS cost FROM api_calls WHERE service = ? AND ts_ms >= ?',
          )
          .get(service, sinceMs)?.cost ?? 0
      );
    },
    countSince(service, sinceMs) {
      return (
        db
          .prepare<[string, number], { n: number }>(
            'SELECT count(*) AS n FROM api_calls WHERE service = ? AND ts_ms >= ?',
          )
          .get(service, sinceMs)?.n ?? 0
      );
    },
  };
}
