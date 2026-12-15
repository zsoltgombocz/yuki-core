import { err, formatHhMm, ok, parseHhMm, startOfLocalDay, type Result } from '@yuki/kernel';
import type { LaneNamer } from '@yuki/context';
import type { Db } from '@yuki/memory';
import { queryTurns, resolveLanes } from '@yuki/observability';

/** One agent run (turn), as `yukictl logs` shows it. */
export type RunLogLine = {
  runId: string;
  startedAt: string;
  kind: string;
  lane: string | null;
  laneName: string;
  outcome: string;
  /** Models of the run's own role that answered; `fallback` when one is not the role's primary. */
  models: string[];
  fallback: boolean;
  /** Tool names in call order; a failed call ends with `!`. */
  tools: string[];
  latencyMs: number | null;
  costUsd: number;
  error: string | null;
};

/** Options of {@link readRunLog}. */
export type RunLogOptions = {
  /** ISO instant; runs started before it are left out. */
  since: string;
  /** Lane id or name (`#general`, `general`, `DM with Morgan`). */
  lane?: string;
  limit: number;
  laneName: LaneNamer;
  /** The primary model of a role (fallback detection). */
  primaryModel: (role: string) => string | undefined;
};

/** The runs since `since`, oldest first (the newest `limit`). Read-only; same query as `GET /api/v1/turns`. */
export function readRunLog(db: Db, opts: RunLogOptions): RunLogLine[] {
  const rows = queryTurns(
    {
      db,
      laneName: opts.laneName,
      primaryModel: opts.primaryModel,
      hasTrace: () => false,
      timezone: 'UTC',
    },
    {
      since: opts.since,
      ...(opts.lane !== undefined ? { lanes: resolveLanes(db, opts.laneName, opts.lane) } : {}),
    },
    opts.limit,
  );
  return rows.reverse().map(({ summary: t }) => ({
    runId: t.runId,
    startedAt: t.startedAt,
    kind: t.kind,
    lane: t.lane,
    laneName: t.laneName,
    outcome: t.outcome,
    models: t.models,
    fallback: t.fallback,
    tools: t.tools.map((x) => (x.ok ? x.name : `${x.name}!`)),
    latencyMs: t.latencyMs,
    costUsd: t.costUsd,
    error: t.error,
  }));
}

/** One compact line: time, lane, kind, outcome, model, tools, latency, cost. */
export function formatRunLine(l: RunLogLine, tz: string): string {
  const time = formatHhMm(new Date(l.startedAt), tz);
  const secs = new Date(l.startedAt).toISOString().slice(17, 19);
  const latency = l.latencyMs === null ? '…' : `${(l.latencyMs / 1000).toFixed(1)}s`;
  const model = l.models.length > 0 ? l.models.join(',') : '-';
  return [
    `${time}:${secs}`,
    l.laneName.padEnd(26),
    l.kind.padEnd(9),
    l.outcome.padEnd(10),
    `${model}${l.fallback ? ' (fallback)' : ''}`,
    l.tools.length > 0 ? `[${l.tools.join(' ')}]` : '[]',
    latency,
    `$${l.costUsd.toFixed(4)}`,
    ...(l.error !== null ? [`! ${l.error.slice(0, 120)}`] : []),
  ].join('  ');
}

/** `--since`: `HH:MM` (today, local), `30m` / `2h` / `1d` ago, or an ISO time. Default: start of today. */
export function parseSince(arg: string | undefined, now: Date, tz: string): Result<string, string> {
  if (arg === undefined) return ok(startOfLocalDay(now, tz).toISOString());
  const rel = /^(\d+)([mhd])$/.exec(arg);
  if (rel) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as 'm' | 'h' | 'd'];
    return ok(new Date(now.getTime() - Number(rel[1]) * unit).toISOString());
  }
  const hhmm = parseHhMm(arg);
  if (hhmm !== undefined)
    return ok(new Date(startOfLocalDay(now, tz).getTime() + hhmm * 60_000).toISOString());
  const t = Date.parse(arg);
  return Number.isNaN(t)
    ? err(`--since must be HH:MM, 30m, 2h, 1d or an ISO time, not "${arg}"`)
    : ok(new Date(t).toISOString());
}
