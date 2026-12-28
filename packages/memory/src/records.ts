import type { Clock, IdGenerator, RunId } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import type { Db } from './db.js';

/** Kinds of runs. */
export type RunKind =
  'chat' | 'proactive' | 'heartbeat' | 'nightly' | 'weekly' | 'backup' | 'utility' | 'migration';

/** Agent and job runs (`runs`). */
export interface RunRepository {
  /** Record the start of a run and return its id. */
  start(input: { kind: RunKind; lane?: string; person?: string; taint: Visibility }): RunId;
  /** Update the recorded taint (it only gets stricter during a run). */
  setTaint(id: RunId, taint: Visibility): void;
  /** Record the end of a run. */
  finish(id: RunId, outcome: string, error?: string): void;
  /**
   * After a restart: runs a previous process left without an end are marked
   * `interrupted` now. Returns their ids.
   */
  interruptOpen(): RunId[];
}

/** One LLM attempt. */
export type LlmCallInput = {
  runId?: RunId;
  role: string;
  model: string;
  purpose: string;
  attempt: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  outcome: string;
  error?: string;
  /** A call of the inner life (ticks, research, heartbeats): counts toward its budget share. */
  innerLife?: boolean;
};

/** Spend in USD since an instant, total and by role. */
/** Spend in USD: in all, by role, and of the inner life. */
export type Spend = { total: number; byRole: Record<string, number>; innerLife: number };

/** The `llm_calls` table. */
export interface LlmCallRepository {
  /** Record one attempt. */
  record(call: LlmCallInput): string;
  /** Spend since `sinceMs` (epoch ms). */
  spendSince(sinceMs: number): Spend;
}

/** One tool call, arguments already redacted. */
export type ToolCallInput = {
  runId?: RunId;
  tool: string;
  argsRedacted: unknown;
  resultSummary: string;
  ok: boolean;
  durationMs: number;
};

/** The `tool_calls` table. */
export interface ToolCallRepository {
  /** Record one call. */
  record(call: ToolCallInput): string;
  /** Calls per tool since an ISO time (names and counts only; for the activity log). */
  countsSince(sinceIso: string): { tool: string; calls: number; failed: number }[];
}

/** Create the SQLite {@link RunRepository}. */
export function createRunRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): RunRepository {
  return {
    start(input) {
      const id = deps.ids();
      db.prepare(
        'INSERT INTO runs (id, kind, lane, person_id, started_at, taint_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        input.kind,
        input.lane ?? null,
        input.person ?? null,
        deps.clock.now().toISOString(),
        JSON.stringify(input.taint),
      );
      return id;
    },
    setTaint(id, taint) {
      db.prepare('UPDATE runs SET taint_json = ? WHERE id = ?').run(JSON.stringify(taint), id);
    },
    interruptOpen() {
      const ids = db
        .prepare<[], { id: string }>(
          'SELECT id FROM runs WHERE outcome IS NULL AND ended_at IS NULL',
        )
        .all()
        .map((r) => r.id);
      if (ids.length > 0)
        db.prepare(
          "UPDATE runs SET ended_at = ?, outcome = 'interrupted', error = ? WHERE outcome IS NULL AND ended_at IS NULL",
        ).run(deps.clock.now().toISOString(), 'the process stopped while the run was going');
      return ids;
    },
    finish(id, outcome, error) {
      db.prepare('UPDATE runs SET ended_at = ?, outcome = ?, error = ? WHERE id = ?').run(
        deps.clock.now().toISOString(),
        outcome,
        error ?? null,
        id,
      );
    },
  };
}

/** Create the SQLite {@link LlmCallRepository}. */
export function createLlmCallRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): LlmCallRepository {
  return {
    record(c) {
      const id = deps.ids();
      const now = deps.clock.now();
      db.prepare(
        `INSERT INTO llm_calls (id, run_id, role, model, purpose, attempt, input_tokens, cached_tokens, output_tokens,
          cost_usd, latency_ms, outcome, error, ts, ts_ms, inner_life) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        c.runId ?? null,
        c.role,
        c.model,
        c.purpose,
        c.attempt,
        c.inputTokens,
        c.cachedTokens,
        c.outputTokens,
        c.costUsd,
        c.latencyMs,
        c.outcome,
        c.error ?? null,
        now.toISOString(),
        now.getTime(),
        c.innerLife === true ? 1 : 0,
      );
      return id;
    },
    spendSince(sinceMs) {
      const rows = db
        .prepare<[number], { role: string; cost: number; inner: number }>(
          'SELECT role, sum(cost_usd) AS cost, sum(CASE WHEN inner_life = 1 THEN cost_usd ELSE 0 END) AS inner FROM llm_calls WHERE ts_ms >= ? GROUP BY role',
        )
        .all(sinceMs);
      const byRole: Record<string, number> = {};
      let total = 0;
      let innerLife = 0;
      for (const r of rows) {
        byRole[r.role] = r.cost;
        total += r.cost;
        innerLife += r.inner;
      }
      // Paid reads of outside APIs (X) count toward the same daily budget, by service.
      const api = db
        .prepare<[number], { service: string; cost: number }>(
          'SELECT service, sum(cost_usd) AS cost FROM api_calls WHERE ts_ms >= ? GROUP BY service',
        )
        .all(sinceMs);
      for (const r of api) {
        if (r.cost <= 0) continue;
        byRole[r.service] = (byRole[r.service] ?? 0) + r.cost;
        total += r.cost;
      }
      return { total, byRole, innerLife };
    },
  };
}

/** Create the SQLite {@link ToolCallRepository}. */
export function createToolCallRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ToolCallRepository {
  return {
    record(c) {
      const id = deps.ids();
      db.prepare(
        `INSERT INTO tool_calls (id, run_id, tool, args_json_redacted, result_summary, ok, duration_ms, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        c.runId ?? null,
        c.tool,
        JSON.stringify(c.argsRedacted),
        c.resultSummary,
        c.ok ? 1 : 0,
        c.durationMs,
        deps.clock.now().toISOString(),
      );
      return id;
    },
    countsSince(sinceIso) {
      return db
        .prepare<[string], { tool: string; calls: number; failed: number }>(
          `SELECT tool, count(*) AS calls, sum(1 - ok) AS failed FROM tool_calls
           WHERE ts >= ? GROUP BY tool ORDER BY calls DESC, tool`,
        )
        .all(sinceIso);
    },
  };
}
