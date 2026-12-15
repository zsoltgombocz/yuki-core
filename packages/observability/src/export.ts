import { err, ok, zonedToUtc, type Result } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { ActivityLogRepository, LogStore, RunTrace, TraceStore } from '@yuki/memory';
import {
  CONTRACT_VERSION,
  type ActivityLogEntryContract,
  type ExportDocument,
  type LogEvent,
} from './contracts.js';
import { queryCosts, queryTurns, readRunDetail, type QueryContext } from './queries.js';

/** What an export reads. */
export type ExportSources = {
  query: QueryContext;
  activityLog: Pick<ActivityLogRepository, 'query'>;
  logs?: Pick<LogStore, 'query'>;
  traces?: Pick<TraceStore, 'read'>;
};

/** Range and options of one export. */
export type ExportRequest = {
  /** First local day `YYYY-MM-DD`, inclusive. */
  from: string;
  /** Last local day, inclusive. */
  to: string;
  traces: boolean;
};

/** Why an export was refused. */
export type ExportError =
  { code: 'bad_range'; message: string } | { code: 'too_large'; message: string };

/** The export's limits (`observability.api.export_max_days`, `export_max_bytes`). */
export type ExportLimits = { maxDays: number; maxBytes: number };

/** Rows read per page from newest-first stores. */
const PAGE = 5000;
/** Upper bound on rows of one kind (a safety net under the byte limit). */
const MAX_ROWS = 2_000_000;

const parseDay = (d: string): { year: number; month: number; day: number } | undefined => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
  if (!m) return undefined;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
    ? { year, month, day }
    : undefined;
};

/** The file name of an export download. */
export function exportFileName(req: Pick<ExportRequest, 'from' | 'to'>): string {
  return `yuki-export-${req.from}_${req.to}.json.gz`;
}

/**
 * Build the export document of a local-day range as JSON text:
 * activity log, every run of every kind (summaries and details), log events,
 * the heartbeat's outreach decisions, stored messages, memories created or
 * changed in the range (deleted ones left out), costs, and traces on request.
 * The same function serves `GET /api/v1/export` and `yukictl export`. The
 * size is checked section by section against `maxBytes`, so an oversized
 * export stops early.
 */
export function buildExport(
  src: ExportSources,
  req: ExportRequest,
  limits: ExportLimits,
  now: Date,
): Result<string, ExportError> {
  const tz = src.query.timezone;
  const a = parseDay(req.from);
  const b = parseDay(req.to);
  if (!a || !b)
    return err({ code: 'bad_range', message: 'from and to must be valid YYYY-MM-DD days' });
  const days = Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
  if (days < 0) return err({ code: 'bad_range', message: 'to is before from' });
  if (days + 1 > limits.maxDays)
    return err({
      code: 'bad_range',
      message: `the range is ${String(days + 1)} days; at most ${String(limits.maxDays)}`,
    });
  const since = zonedToUtc(a, tz).toISOString();
  const until = zonedToUtc({ ...b, day: b.day + 1 }, tz).toISOString();
  const db = src.query.db;

  let bytes = 0;
  const parts: string[] = [];
  /** Add one section; refuse once the document would pass the limit. */
  const section = (key: string, value: unknown): Result<void, ExportError> => {
    const text = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > limits.maxBytes)
      return err({
        code: 'too_large',
        message: `the export passes ${String(limits.maxBytes)} bytes at "${key}": shorten the range${req.traces ? ' or leave traces out' : ''}`,
      });
    parts.push(text);
    return ok();
  };

  const head: Pick<
    ExportDocument,
    'exportVersion' | 'contractVersion' | 'timezone' | 'from' | 'to' | 'generatedAt'
  > = {
    exportVersion: 1,
    contractVersion: CONTRACT_VERSION,
    timezone: tz,
    from: req.from,
    to: req.to,
    generatedAt: now.toISOString(),
  };
  for (const [k, v] of Object.entries(head)) {
    const r = section(k, v);
    if (!r.ok) return r;
  }

  // Activity log, oldest first.
  const activity: ActivityLogEntryContract[] = [];
  for (let before: number | undefined; activity.length < MAX_ROWS;) {
    const page = src.activityLog.query(
      { since, until, ...(before !== undefined ? { beforeId: before } : {}) },
      PAGE,
    );
    activity.push(...page);
    if (page.length < PAGE) break;
    before = page.at(-1)?.id;
  }
  let r = section('activityLog', activity.reverse());
  if (!r.ok) return r;

  // Every run of every kind, oldest first, with details.
  const turns = queryTurns(src.query, { since, until }, MAX_ROWS)
    .map((t) => t.summary)
    .reverse();
  r = section('turns', turns);
  if (!r.ok) return r;
  const runs = turns.flatMap((t) => {
    const d = readRunDetail(src.query, t.runId);
    return d ? [d] : [];
  });
  r = section('runs', runs);
  if (!r.ok) return r;

  // Log events, oldest first.
  const logs: LogEvent[] = [];
  if (src.logs) {
    for (let before: number | undefined; logs.length < MAX_ROWS;) {
      const page = src.logs.query(
        { since, until, ...(before !== undefined ? { beforeId: before } : {}) },
        PAGE,
      );
      logs.push(...page.map((e): LogEvent => ({ ...e })));
      if (page.length < PAGE) break;
      before = page.at(-1)?.id;
    }
  }
  r = section('logs', logs.reverse());
  if (!r.ok) return r;

  // The heartbeat's recorded outreach decisions whose gate hour falls in the range.
  const state = db
    .prepare<[], { state_json: string }>("SELECT state_json FROM jobs WHERE name = 'heartbeat'")
    .get();
  let decisions: Record<string, unknown>[] = [];
  try {
    const parsed: unknown = state ? JSON.parse(state.state_json) : {};
    const list = (parsed as { outreach?: unknown }).outreach;
    if (Array.isArray(list))
      decisions = list.filter(
        (d): d is Record<string, unknown> =>
          typeof d === 'object' &&
          d !== null &&
          typeof (d as { hour?: unknown }).hour === 'string' &&
          typeof (d as { runId?: unknown }).runId === 'string' &&
          (d as { hour: string }).hour.slice(0, 10) >= req.from &&
          (d as { hour: string }).hour.slice(0, 10) <= req.to,
      );
  } catch {
    decisions = [];
  }
  r = section('outreachDecisions', decisions);
  if (!r.ok) return r;

  const laneText = (lane: string): string => {
    const l = src.query.laneName(lane);
    return `${l.platform} ${l.name}`;
  };
  // Stored labels are written by code; a corrupt one is an error, never guessed.
  const label = (json: string): Visibility => visibilitySchema.parse(JSON.parse(json));

  // Stored messages of every lane, oldest first.
  const messages = db
    .prepare<
      [string, string],
      {
        id: string;
        ts: string;
        channel: string;
        role: 'user' | 'yuki';
        person_id: string | null;
        text: string;
        visibility_json: string;
        run_id: string | null;
      }
    >(
      'SELECT id, ts, channel, role, person_id, text, visibility_json, run_id FROM messages WHERE ts >= ? AND ts < ? ORDER BY ts, rowid',
    )
    .all(since, until)
    .map((m) => ({
      id: m.id,
      ts: m.ts,
      lane: m.channel,
      laneName: laneText(m.channel),
      role: m.role,
      personId: m.person_id,
      text: m.text,
      visibility: label(m.visibility_json),
      runId: m.run_id,
    }));
  r = section('messages', messages);
  if (!r.ok) return r;

  // Memories created or changed in the range; deleted (purged) ones never.
  const memories = db
    .prepare<
      [string, string, string, string],
      {
        id: string;
        kind: string;
        person_id: string | null;
        title: string | null;
        section: string | null;
        content: string;
        status: string;
        visibility_json: string;
        created_at: string;
        updated_at: string;
        valid_until: string | null;
      }
    >(
      `SELECT id, kind, person_id, title, section, content, status, visibility_json, created_at, updated_at, valid_until
       FROM memories WHERE status != 'deleted' AND ((created_at >= ? AND created_at < ?) OR (updated_at >= ? AND updated_at < ?))
       ORDER BY created_at, seq`,
    )
    .all(since, until, since, until)
    .map((m) => ({
      id: m.id,
      kind: m.kind,
      personId: m.person_id,
      title: m.title,
      section: m.section,
      content: m.content,
      status: m.status,
      visibility: label(m.visibility_json),
      createdAt: m.created_at,
      updatedAt: m.updated_at,
      validUntil: m.valid_until,
    }));
  r = section('memories', memories);
  if (!r.ok) return r;

  r = section('costs', queryCosts(src.query, { since, until }));
  if (!r.ok) return r;

  if (req.traces && src.traces) {
    const traces: RunTrace[] = [];
    for (const t of turns) {
      const tr = src.traces.read(t.runId, { kind: 'operator' });
      if (tr) traces.push(tr);
    }
    r = section('traces', traces);
    if (!r.ok) return r;
  }
  return ok(`{${parts.join(',')}}`);
}
