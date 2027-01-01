import type { LaneNamer } from '@yuki/context';
import { localDayKey } from '@yuki/kernel';
import type { Db } from '@yuki/memory';
import { visibilitySchema } from '@yuki/events';
import { z } from 'zod';
import type {
  CostRow,
  Job,
  Reminder,
  RunDetail,
  StatusNow,
  TurnStats,
  TurnSummary,
} from './contracts.js';

/** What the read queries need besides the database. */
export type QueryContext = {
  db: Db;
  laneName: LaneNamer;
  /** Primary model of a role (fallback detection). */
  primaryModel: (role: string) => string | undefined;
  /** Whether a run has a trace (cheap; reads no content). */
  hasTrace: (runId: string) => boolean;
  timezone: string;
  /** The owner's PersonId (people: `isOwner`, effective outreach). */
  ownerId?: string;
  /** The core release this daemon runs, written into every export. */
  coreVersion?: string;
  /**
   * A few settings that explain the mind's behavior (tick cap, web slots, request timeout),
   * for the mind export. Numbers and switches only; never secrets.
   */
  settings?: Record<string, number | boolean>;
};

/** Filter of {@link queryTurns}. */
export type TurnFilter = {
  since?: string;
  until?: string;
  /** Lane ids (already resolved from names). */
  lanes?: string[];
  persons?: string[];
  /** Only these runs. */
  runIds?: string[];
  outcome?: string;
  kind?: string;
  q?: string;
  /** Keyset: older than this (started_at, rowid). */
  before?: { t: string; r: number };
  /** Only chat and proactive runs (turns) unless `kind` is given. */
  turnsOnly?: boolean;
};

type RunRow = {
  rowid: number;
  id: string;
  kind: string;
  lane: string | null;
  person_id: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  error: string | null;
  taint_json: string;
};

const PREVIEW = 300;
const preview = (s: string | undefined): string | null =>
  s === undefined ? null : s.length > PREVIEW ? `${s.slice(0, PREVIEW)}…` : s;
/** A LIKE pattern for a substring, its wildcards escaped (use with `ESCAPE '\\'`). */
export const likeArg = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Lane ids matching an id or a readable name (`#general`, `general`, `DM with Morgan`). */
export function resolveLanes(db: Db, laneName: LaneNamer, input: string): string[] {
  const want = input.trim().toLowerCase().replace(/^#/, '');
  const lanes = db
    .prepare<[], { lane: string }>(
      'SELECT DISTINCT lane FROM runs WHERE lane IS NOT NULL UNION SELECT DISTINCT channel FROM messages',
    )
    .all()
    .map((r) => r.lane);
  const hits = lanes.filter((l) => {
    const n = laneName(l).name.toLowerCase().replace(/^#/, '');
    return l.toLowerCase() === want || n === want || l.endsWith(`:${want}`);
  });
  return hits.length > 0 ? hits : [input];
}

/** Person ids matching an id or a display name (case-insensitive). */
export function resolvePersons(db: Db, input: string): string[] {
  if (input.includes(':')) return [input];
  const rows = db
    .prepare<[string], { id: string }>(
      'SELECT id FROM persons WHERE lower(display_name) = lower(?)',
    )
    .all(input);
  return rows.length > 0 ? rows.map((r) => r.id) : [input];
}

/** The WHERE clause of a turn filter (over `runs`, unaliased). */
function turnWhere(f: TurnFilter): { sql: string; args: (string | number)[] } {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]): void => {
    parts.push(sql);
    args.push(...a);
  };
  if (f.since !== undefined) add('started_at >= ?', new Date(f.since).toISOString());
  if (f.until !== undefined) add('started_at < ?', new Date(f.until).toISOString());
  if (f.lanes) add(`lane IN (${f.lanes.map(() => '?').join(',')})`, ...f.lanes);
  if (f.persons) add(`person_id IN (${f.persons.map(() => '?').join(',')})`, ...f.persons);
  if (f.runIds) add(`id IN (${f.runIds.map(() => '?').join(',')})`, ...f.runIds);
  if (f.outcome === 'running') add('outcome IS NULL');
  else if (f.outcome !== undefined) add('outcome = ?', f.outcome);
  if (f.kind !== undefined) add('kind = ?', f.kind);
  else if (f.turnsOnly === true) parts.push("kind IN ('chat', 'proactive')");
  if (f.before)
    add('(started_at < ? OR (started_at = ? AND rowid < ?))', f.before.t, f.before.t, f.before.r);
  if (f.q !== undefined) {
    const like = likeArg(f.q);
    parts.push(`(error LIKE ? ESCAPE '\\' OR EXISTS (
      SELECT 1 FROM messages y WHERE y.run_id = runs.id AND (y.text LIKE ? ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM messages u, json_each(u.event_ids_json) ue, json_each(y.event_ids_json) ye
        WHERE u.role = 'user' AND u.session_id = y.session_id AND ue.value = ye.value AND u.text LIKE ? ESCAPE '\\'))))`);
    args.push(like, like, like);
  }
  return { sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', args };
}

/** Turns (agent runs), newest first; `limit + 1` rows tell whether there is a next page. */
export function queryTurns(
  ctx: QueryContext,
  f: TurnFilter,
  limit: number,
): { summary: TurnSummary; key: { t: string; r: number } }[] {
  const w = turnWhere(f);
  const rows = ctx.db
    .prepare<(string | number)[], RunRow>(
      `SELECT rowid, id, kind, lane, person_id, started_at, ended_at, outcome, error, taint_json FROM runs
       ${w.sql} ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .all(...w.args, limit);
  return rows.map((r) => ({ summary: summarize(ctx, r), key: { t: r.started_at, r: r.rowid } }));
}

/** How many turns match a filter, by kind and by outcome, and what their model calls cost. */
export function turnStats(ctx: QueryContext, f: Omit<TurnFilter, 'before'>): TurnStats {
  const w = turnWhere(f);
  const byKind: Record<string, number> = {};
  const byOutcome: Record<string, number> = {};
  let total = 0;
  for (const r of ctx.db
    .prepare<(string | number)[], { kind: string; outcome: string; n: number }>(
      `SELECT kind, coalesce(outcome, 'running') AS outcome, count(*) AS n FROM runs ${w.sql} GROUP BY 1, 2`,
    )
    .all(...w.args)) {
    total += r.n;
    byKind[r.kind] = (byKind[r.kind] ?? 0) + r.n;
    byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + r.n;
  }
  const cost =
    ctx.db
      .prepare<(string | number)[], { c: number | null }>(
        `SELECT sum(cost_usd) AS c FROM llm_calls WHERE run_id IN (SELECT id FROM runs ${w.sql})`,
      )
      .get(...w.args)?.c ?? 0;
  return { total, byKind, byOutcome, costUsd: Math.round(cost * 1e6) / 1e6 };
}

/** One run row as a {@link TurnSummary}. */
function summarize(ctx: QueryContext, r: RunRow): TurnSummary {
  const db = ctx.db;
  const calls = db
    .prepare<
      [string],
      {
        role: string;
        model: string;
        cost_usd: number;
        input_tokens: number;
        output_tokens: number;
        cached_tokens: number;
        outcome: string;
      }
    >(
      'SELECT role, model, cost_usd, input_tokens, output_tokens, cached_tokens, outcome FROM llm_calls WHERE run_id = ? ORDER BY ts_ms, rowid',
    )
    .all(r.id);
  // The run's own role is the role of its first call; utility helpers are left out of models.
  const role = calls[0]?.role;
  const own = calls.filter((c) => c.role === role && c.outcome === 'ok');
  const models: string[] = [];
  for (const c of own) if (!models.includes(c.model)) models.push(c.model);
  const tools = db
    .prepare<[string], { tool: string; ok: number }>(
      'SELECT tool, ok FROM tool_calls WHERE run_id = ? ORDER BY ts, rowid',
    )
    .all(r.id)
    .map((t) => ({ name: t.tool, ok: t.ok === 1 }));
  const reply = db
    .prepare<
      [string],
      {
        id: string;
        text: string;
        platform_message_id: string | null;
        session_id: string;
        event_ids_json: string;
      }
    >(
      "SELECT id, text, platform_message_id, session_id, event_ids_json FROM messages WHERE run_id = ? AND role = 'yuki' ORDER BY ts, rowid LIMIT 1",
    )
    .get(r.id);
  const question = reply
    ? db
        .prepare<[string, string], { text: string }>(
          `SELECT u.text FROM messages u, json_each(u.event_ids_json) ue
           WHERE u.role = 'user' AND u.session_id = ? AND ue.value IN (SELECT value FROM json_each(?)) ORDER BY u.ts, u.rowid`,
        )
        .all(reply.session_id, reply.event_ids_json)
        .map((m) => m.text)
        .join('\n')
    : undefined;
  const named = r.lane !== null ? ctx.laneName(r.lane) : undefined;
  const sum = (k: 'cost_usd' | 'input_tokens' | 'output_tokens' | 'cached_tokens'): number =>
    calls.reduce((a, c) => a + c[k], 0);
  return {
    runId: r.id,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    kind: r.kind,
    lane: r.lane,
    laneName: named ? `${named.platform} ${named.name}` : '-',
    person: r.person_id,
    personName:
      r.person_id !== null
        ? (db
            .prepare<[string], { display_name: string }>(
              'SELECT display_name FROM persons WHERE id = ?',
            )
            .get(r.person_id)?.display_name ?? null)
        : null,
    outcome: r.outcome ?? 'running',
    models,
    fallback: own.some((c) => {
      const primary = ctx.primaryModel(c.role);
      return primary !== undefined && c.model !== primary;
    }),
    tools,
    latencyMs: r.ended_at !== null ? Date.parse(r.ended_at) - Date.parse(r.started_at) : null,
    inputTokens: sum('input_tokens'),
    outputTokens: sum('output_tokens'),
    cachedTokens: sum('cached_tokens'),
    costUsd: Math.round(sum('cost_usd') * 1e6) / 1e6,
    error: r.error,
    question: question !== undefined && question !== '' ? preview(question) : null,
    reply: preview(reply?.text),
    replyMessageId: reply?.id ?? null,
    replyPlatformMessageId: reply?.platform_message_id ?? null,
    hasTrace: ctx.hasTrace(r.id),
  };
}

const taintSchema = visibilitySchema;

/** A run with its calls and messages; undefined when unknown. */
export function readRunDetail(
  ctx: QueryContext,
  runId: string,
  base = '/api/v1',
): RunDetail | undefined {
  const r = ctx.db
    .prepare<[string], RunRow>(
      'SELECT rowid, id, kind, lane, person_id, started_at, ended_at, outcome, error, taint_json FROM runs WHERE id = ?',
    )
    .get(runId);
  if (!r) return undefined;
  const summary = summarize(ctx, r);
  const vis = taintSchema.safeParse(JSON.parse(r.taint_json));
  const llmCalls = ctx.db
    .prepare<
      [string],
      {
        id: string;
        ts: string;
        role: string;
        model: string;
        purpose: string;
        attempt: number;
        input_tokens: number;
        cached_tokens: number;
        output_tokens: number;
        cost_usd: number;
        latency_ms: number;
        outcome: string;
        error: string | null;
      }
    >('SELECT * FROM llm_calls WHERE run_id = ? ORDER BY ts_ms, rowid')
    .all(runId)
    .map((c) => ({
      id: c.id,
      time: c.ts,
      role: c.role,
      model: c.model,
      purpose: c.purpose,
      attempt: c.attempt,
      inputTokens: c.input_tokens,
      cachedTokens: c.cached_tokens,
      outputTokens: c.output_tokens,
      costUsd: c.cost_usd,
      latencyMs: c.latency_ms,
      outcome: c.outcome,
      error: c.error,
    }));
  const toolCalls = ctx.db
    .prepare<
      [string],
      {
        id: string;
        ts: string;
        tool: string;
        args_json_redacted: string;
        result_summary: string | null;
        ok: number;
        duration_ms: number;
      }
    >('SELECT * FROM tool_calls WHERE run_id = ? ORDER BY ts, rowid')
    .all(runId)
    .map((t) => ({
      id: t.id,
      time: t.ts,
      tool: t.tool,
      arguments: t.args_json_redacted,
      resultSummary: t.result_summary,
      ok: t.ok === 1,
      durationMs: t.duration_ms,
    }));
  type MsgRow = {
    id: string;
    ts: string;
    role: 'user' | 'yuki';
    person_id: string | null;
    channel: string;
    text: string;
    platform_message_id: string | null;
  };
  const replies = ctx.db
    .prepare<[string], MsgRow & { session_id: string; event_ids_json: string }>(
      'SELECT * FROM messages WHERE run_id = ? ORDER BY ts, rowid',
    )
    .all(runId);
  const questions = replies.flatMap((y) =>
    ctx.db
      .prepare<[string, string], MsgRow>(
        `SELECT DISTINCT u.id, u.ts, u.role, u.person_id, u.channel, u.text, u.platform_message_id FROM messages u, json_each(u.event_ids_json) ue
         WHERE u.role = 'user' AND u.session_id = ? AND ue.value IN (SELECT value FROM json_each(?)) ORDER BY u.ts`,
      )
      .all(y.session_id, y.event_ids_json),
  );
  const seen = new Set<string>();
  const messages = [...questions, ...replies]
    .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .map((m) => ({
      id: m.id,
      time: m.ts,
      role: m.role,
      personId: m.person_id,
      channel: m.channel,
      text: m.text,
      platformMessageId: m.platform_message_id,
    }));
  return {
    run: summary,
    visibility: vis.success ? vis.data : { kind: 'private', audience: [] },
    llmCalls,
    toolCalls,
    messages,
    links: {
      trace: summary.hasTrace ? `${base}/runs/${runId}/trace` : null,
      logs: `${base}/logs?run_id=${runId}`,
      activity_log: `${base}/activity-log?run_id=${runId}`,
    },
  };
}

/**
 * Which run a message belongs to: a run id, a message id or a Discord message
 * id; a user message resolves to the reply that answered it (or the first
 * reply after it in the conversation).
 */
export function resolveRunId(
  db: Db,
  arg: { id: string } | { last: true; lanes?: string[] },
): string | undefined {
  if ('last' in arg) {
    const lanes = arg.lanes;
    return db
      .prepare<string[], { id: string }>(
        `SELECT id FROM runs WHERE kind IN ('chat', 'proactive') ${lanes ? `AND lane IN (${lanes.map(() => '?').join(',')})` : ''} ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(...(lanes ?? []))?.id;
  }
  const run = db.prepare<[string], { id: string }>('SELECT id FROM runs WHERE id = ?').get(arg.id);
  if (run) return run.id;
  const msg = db
    .prepare<
      [string, string],
      {
        id: string;
        session_id: string;
        ts: string;
        role: string;
        run_id: string | null;
        event_ids_json: string;
      }
    >(
      'SELECT id, session_id, ts, role, run_id, event_ids_json FROM messages WHERE id = ? OR platform_message_id = ? LIMIT 1',
    )
    .get(arg.id, arg.id);
  if (!msg) return undefined;
  if (msg.role === 'yuki') return msg.run_id ?? undefined;
  const answered = db
    .prepare<[string, string], { run_id: string }>(
      `SELECT y.run_id FROM messages y, json_each(y.event_ids_json) ye
       WHERE y.role = 'yuki' AND y.session_id = ? AND y.run_id IS NOT NULL AND ye.value IN (SELECT value FROM json_each(?))
       ORDER BY y.ts LIMIT 1`,
    )
    .get(msg.session_id, msg.event_ids_json);
  if (answered) return answered.run_id;
  return (
    db
      .prepare<[string, string], { run_id: string }>(
        "SELECT run_id FROM messages WHERE session_id = ? AND role = 'yuki' AND run_id IS NOT NULL AND ts >= ? ORDER BY ts, rowid LIMIT 1",
      )
      .get(msg.session_id, msg.ts)?.run_id ?? undefined
  );
}

/** Spend per local day, role and model, newest day first. */
export function queryCosts(
  ctx: QueryContext,
  f: { since: string; until?: string; role?: string; model?: string },
): CostRow[] {
  const parts = ['ts_ms >= ?'];
  const args: (string | number)[] = [Date.parse(f.since)];
  const add = (sql: string, ...a: (string | number)[]): void => {
    parts.push(sql);
    args.push(...a);
  };
  if (f.until !== undefined) add('ts_ms < ?', Date.parse(f.until));
  if (f.role !== undefined) add('role = ?', f.role);
  if (f.model !== undefined) add('model = ?', f.model);
  const rows = ctx.db
    .prepare<
      (string | number)[],
      {
        ts: string;
        role: string;
        model: string;
        outcome: string;
        input_tokens: number;
        cached_tokens: number;
        output_tokens: number;
        cost_usd: number;
      }
    >(
      `SELECT ts, role, model, outcome, input_tokens, cached_tokens, output_tokens, cost_usd FROM llm_calls WHERE ${parts.join(' AND ')}`,
    )
    .all(...args);
  const by = new Map<string, CostRow>();
  for (const r of rows) {
    const day = localDayKey(new Date(r.ts), ctx.timezone);
    const key = `${day}\u0000${r.role}\u0000${r.model}`;
    const row = by.get(key) ?? {
      day,
      role: r.role,
      model: r.model,
      calls: 0,
      failedCalls: 0,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    };
    row.calls++;
    if (r.outcome !== 'ok') row.failedCalls++;
    row.inputTokens += r.input_tokens;
    row.cachedTokens += r.cached_tokens;
    row.outputTokens += r.output_tokens;
    row.costUsd += r.cost_usd;
    by.set(key, row);
  }
  return [...by.values()]
    .map((r) => ({ ...r, costUsd: Math.round(r.costUsd * 1e6) / 1e6 }))
    .sort(
      (a, b) =>
        b.day.localeCompare(a.day) ||
        a.role.localeCompare(b.role) ||
        a.model.localeCompare(b.model),
    );
}

/** Purposes of upkeep calls: the nightly and weekly jobs and conversation bookkeeping. */
const UPKEEP_PURPOSES = new Set([
  'segment_summary',
  'segment_facts',
  'summary',
  'weekly',
  'mind_labels',
]);

/** Where a model call's cost belongs: the inner life, upkeep, or chat (everything else). */
export function costOrigin(purpose: string, innerLife: boolean): 'chat' | 'inner_life' | 'upkeep' {
  if (innerLife) return 'inner_life';
  if (purpose.startsWith('nightly') || UPKEEP_PURPOSES.has(purpose)) return 'upkeep';
  return 'chat';
}

/** Spend per local day and origin (inner life, upkeep, chat), newest day first. */
export function queryCostsByOrigin(
  ctx: QueryContext,
  f: { since: string; until?: string },
): { day: string; origin: 'chat' | 'inner_life' | 'upkeep'; calls: number; costUsd: number }[] {
  const rows = ctx.db
    .prepare<
      [number, number],
      { ts: string; purpose: string; inner_life: number; cost_usd: number }
    >('SELECT ts, purpose, inner_life, cost_usd FROM llm_calls WHERE ts_ms >= ? AND ts_ms < ?')
    .all(
      Date.parse(f.since),
      f.until !== undefined ? Date.parse(f.until) : Number.MAX_SAFE_INTEGER,
    );
  const by = new Map<
    string,
    { day: string; origin: 'chat' | 'inner_life' | 'upkeep'; calls: number; costUsd: number }
  >();
  for (const r of rows) {
    const day = localDayKey(new Date(r.ts), ctx.timezone);
    const origin = costOrigin(r.purpose, r.inner_life === 1);
    const key = `${day}\u0000${origin}`;
    const row = by.get(key) ?? { day, origin, calls: 0, costUsd: 0 };
    row.calls++;
    row.costUsd += r.cost_usd;
    by.set(key, row);
  }
  return [...by.values()]
    .map((r) => ({ ...r, costUsd: Math.round(r.costUsd * 1e6) / 1e6 }))
    .sort((a, b) => b.day.localeCompare(a.day) || a.origin.localeCompare(b.origin));
}

/** The middle value of a list of numbers (the lower middle of an even count); null when empty. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null;
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** Spend per model over the whole range, with failures and the median answer time; most expensive first. */
export function queryCostsByModel(
  ctx: QueryContext,
  f: { since: string; until?: string },
): {
  model: string;
  calls: number;
  failedCalls: number;
  costUsd: number;
  medianMs: number | null;
}[] {
  const rows = ctx.db
    .prepare<
      [number, number],
      { model: string; outcome: string; latency_ms: number; cost_usd: number }
    >('SELECT model, outcome, latency_ms, cost_usd FROM llm_calls WHERE ts_ms >= ? AND ts_ms < ?')
    .all(
      Date.parse(f.since),
      f.until !== undefined ? Date.parse(f.until) : Number.MAX_SAFE_INTEGER,
    );
  const by = new Map<string, { calls: number; failed: number; cost: number; ms: number[] }>();
  for (const r of rows) {
    const m = by.get(r.model) ?? { calls: 0, failed: 0, cost: 0, ms: [] };
    m.calls++;
    m.cost += r.cost_usd;
    if (r.outcome === 'ok') m.ms.push(r.latency_ms);
    else m.failed++;
    by.set(r.model, m);
  }
  return [...by.entries()]
    .map(([model, m]) => ({
      model,
      calls: m.calls,
      failedCalls: m.failed,
      costUsd: round6(m.cost),
      medianMs: median(m.ms),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || a.model.localeCompare(b.model));
}

/** Most rows {@link queryCostsByPurpose} returns. */
const PURPOSE_ROWS = 100;

/** Spend per recorded purpose over the whole range, with its origin; most expensive first. */
export function queryCostsByPurpose(
  ctx: QueryContext,
  f: { since: string; until?: string },
): {
  purpose: string;
  origin: 'chat' | 'inner_life' | 'upkeep';
  calls: number;
  failedCalls: number;
  costUsd: number;
}[] {
  const rows = ctx.db
    .prepare<
      [number, number],
      { purpose: string; inner_life: number; outcome: string; cost_usd: number }
    >('SELECT purpose, inner_life, outcome, cost_usd FROM llm_calls WHERE ts_ms >= ? AND ts_ms < ?')
    .all(
      Date.parse(f.since),
      f.until !== undefined ? Date.parse(f.until) : Number.MAX_SAFE_INTEGER,
    );
  const by = new Map<
    string,
    {
      purpose: string;
      origin: 'chat' | 'inner_life' | 'upkeep';
      calls: number;
      failedCalls: number;
      costUsd: number;
    }
  >();
  for (const r of rows) {
    const origin = costOrigin(r.purpose, r.inner_life === 1);
    const key = `${r.purpose}\u0000${origin}`;
    const row = by.get(key) ?? { purpose: r.purpose, origin, calls: 0, failedCalls: 0, costUsd: 0 };
    row.calls++;
    if (r.outcome !== 'ok') row.failedCalls++;
    row.costUsd += r.cost_usd;
    by.set(key, row);
  }
  return [...by.values()]
    .map((r) => ({ ...r, costUsd: round6(r.costUsd) }))
    .sort((a, b) => b.costUsd - a.costUsd || a.purpose.localeCompare(b.purpose))
    .slice(0, PURPOSE_ROWS);
}

/** Reminders, soonest due first within the range. */
export function queryReminders(
  ctx: QueryContext,
  f: {
    since?: string;
    until?: string;
    lanes?: string[];
    persons?: string[];
    status?: string;
    q?: string;
  },
  offset: number,
  limit: number,
): Reminder[] {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]): void => {
    parts.push(sql);
    args.push(...a);
  };
  if (f.since !== undefined) add('due_ms >= ?', Date.parse(f.since));
  if (f.until !== undefined) add('due_ms < ?', Date.parse(f.until));
  if (f.lanes) add(`channel IN (${f.lanes.map(() => '?').join(',')})`, ...f.lanes);
  if (f.persons) {
    const ph = f.persons.map(() => '?').join(',');
    parts.push(`(person_id IN (${ph}) OR requested_by IN (${ph}))`);
    args.push(...f.persons, ...f.persons);
  }
  if (f.status !== undefined) add('status = ?', f.status);
  if (f.q !== undefined) add("note LIKE ? ESCAPE '\\'", likeArg(f.q));
  return ctx.db
    .prepare<
      (string | number)[],
      {
        id: string;
        due_at: string;
        note: string;
        origin: 'self' | 'requested';
        requested_by: string | null;
        person_id: string | null;
        channel: string | null;
        visibility_json: string;
        status: Reminder['status'];
        created_run_id: string | null;
        delivered_at: string | null;
        error: string | null;
      }
    >(
      `SELECT * FROM reminders ${parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : ''} ORDER BY due_ms, id LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset)
    .map((r) => {
      const vis = visibilitySchema.safeParse(JSON.parse(r.visibility_json));
      return {
        id: r.id,
        dueAt: r.due_at,
        note: r.note,
        origin: r.origin,
        requestedBy: r.requested_by,
        personId: r.person_id,
        channel: r.channel,
        visibility: vis.success ? vis.data : { kind: 'private', audience: [] },
        status: r.status,
        createdRunId: r.created_run_id,
        deliveredAt: r.delivered_at,
        error: r.error,
      };
    });
}

const stateSchema = z.record(z.string(), z.unknown());

/** Background jobs by name. */
export function queryJobs(
  ctx: QueryContext,
  f: { since?: string; until?: string; outcome?: string; q?: string },
  offset: number,
  limit: number,
): Job[] {
  const parts: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]): void => {
    parts.push(sql);
    args.push(...a);
  };
  if (f.since !== undefined) add('last_run_at >= ?', new Date(f.since).toISOString());
  if (f.until !== undefined) add('last_run_at < ?', new Date(f.until).toISOString());
  if (f.outcome !== undefined) add('last_outcome = ?', f.outcome);
  if (f.q !== undefined) add("name LIKE ? ESCAPE '\\'", likeArg(f.q));
  return ctx.db
    .prepare<
      (string | number)[],
      { name: string; last_run_at: string | null; last_outcome: string | null; state_json: string }
    >(
      `SELECT * FROM jobs ${parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : ''} ORDER BY name LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset)
    .map((j) => {
      const st = stateSchema.safeParse(JSON.parse(j.state_json));
      return {
        name: j.name,
        lastRunAt: j.last_run_at,
        lastOutcome: j.last_outcome,
        state: st.success ? st.data : {},
      };
    });
}

/**
 * What is going on right now: runs in flight, lanes that moved in the last
 * day, the background job the scheduler is running, and the curiosity a
 * research run works on (only while a job runs: a value left by a crash means
 * nothing).
 */
export function readNow(
  ctx: QueryContext,
  live: {
    nowMs: number;
    jobRunning: string | null;
    researchingNodeId: string | null;
    queue?: StatusNow['queue'];
  },
): StatusNow {
  const nameOf = (lane: string): string => {
    const n = ctx.laneName(lane);
    return `${n.platform} ${n.name}`;
  };
  const running = ctx.db
    .prepare<[string], { id: string; lane: string | null; kind: string; started_at: string }>(
      'SELECT id, lane, kind, started_at FROM runs WHERE outcome IS NULL AND ended_at IS NULL AND started_at >= ? ORDER BY started_at, rowid',
    )
    .all(new Date(live.nowMs - 3_600_000).toISOString())
    .map((r) => ({
      runId: r.id,
      lane: r.lane,
      laneName: r.lane !== null ? nameOf(r.lane) : '-',
      kind: r.kind,
      since: r.started_at,
    }));
  const lanes = ctx.db
    .prepare<[string], { channel: string; at: string }>(
      'SELECT channel, max(ts) AS at FROM messages WHERE ts >= ? GROUP BY channel ORDER BY at DESC LIMIT 20',
    )
    .all(new Date(live.nowMs - 86_400_000).toISOString())
    .map((r) => ({ lane: r.channel, laneName: nameOf(r.channel), lastMessageAt: r.at }));
  const node =
    live.jobRunning !== null && live.researchingNodeId !== null
      ? ctx.db
          .prepare<[string], { id: string; title: string }>(
            'SELECT id, title FROM mind_nodes WHERE id = ?',
          )
          .get(live.researchingNodeId)
      : undefined;
  return {
    running,
    lanes,
    jobRunning: live.jobRunning,
    research: node ? { nodeId: node.id, title: node.title } : null,
    // The hourly heartbeat loop is gone: one scheduler runs her work.
    scheduler: 'unified',
    queue: live.queue ?? [],
  };
}

/** The configured primary model of a role (fallback detection). */
export function primaryModelOf(
  config: { llm: { roles: Record<string, { model: string }> } },
  role: string,
): string | undefined {
  return config.llm.roles[role]?.model;
}

/** Thoughts since `sinceMs` by which way they turned (the Mind page's balance). */
export function readThoughtFacing(
  ctx: QueryContext,
  sinceMs: number,
): { outward: number; inward: number; unknown: number } {
  const out = { outward: 0, inward: 0, unknown: 0 };
  for (const r of ctx.db
    .prepare<[number], { facing: string | null; n: number }>(
      'SELECT facing, count(*) AS n FROM thoughts WHERE ts_ms >= ? GROUP BY facing',
    )
    .all(sinceMs)) {
    if (r.facing === 'outward') out.outward += r.n;
    else if (r.facing === 'inward') out.inward += r.n;
    else out.unknown += r.n;
  }
  return out;
}
