import { err, ok, type Result } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { ActivityLogRepository, TraceStore } from '@yuki/memory';
import { CONTRACT_VERSION, type RunExportDocument } from './contracts.js';
import { readRunDetail, type QueryContext } from './queries.js';

/** What a run export reads. */
export type RunExportSources = {
  query: QueryContext;
  activityLog: Pick<ActivityLogRepository, 'query'>;
  traces?: Pick<TraceStore, 'read'>;
};

/** One run export: the run and what to add to it. */
export type RunExportRequest = {
  runId: string;
  /** Add the run trace (every layer, prompts and raw responses). */
  trace: boolean;
  /** Add the conversation of the run's lane around it. */
  conversation: boolean;
};

/** Why a run export was refused. */
export type RunExportError =
  { code: 'not_found'; message: string } | { code: 'too_large'; message: string };

/** Messages of the lane at or before the run kept in the conversation. */
export const RUN_EXPORT_BEFORE = 40;
/** Messages of the lane after the run kept (the reply and what followed). */
export const RUN_EXPORT_AFTER = 10;

/** The file name of a run export download. */
export function runExportFileName(runId: string): string {
  return `yuki-run-${runId}.json.gz`;
}

/**
 * Build the export document of one run as JSON text: the run as the run page
 * shows it, its activity log lines, and on request its trace and the
 * conversation of its lane around it (the 40 messages up to the end of the
 * run and the 10 after). Private content included: only the owner token
 * reaches it.
 */
export function buildRunExport(
  src: RunExportSources,
  req: RunExportRequest,
  maxBytes: number,
  now: Date,
): Result<string, RunExportError> {
  const run = readRunDetail(src.query, req.runId);
  if (!run) return err({ code: 'not_found', message: 'no such run' });
  const activityLog = src.activityLog.query({ runId: req.runId }, 200).reverse();
  const trace = req.trace ? (src.traces?.read(req.runId, { kind: 'operator' }) ?? null) : null;

  let conversation: RunExportDocument['conversation'] = null;
  const lane = run.run.lane;
  if (req.conversation && lane !== null) {
    const at = run.run.endedAt ?? run.run.startedAt;
    type Row = {
      id: string;
      ts: string;
      role: 'user' | 'yuki';
      person_id: string | null;
      text: string;
      visibility_json: string;
      run_id: string | null;
    };
    const cols = 'id, ts, role, person_id, text, visibility_json, run_id';
    const db = src.query.db;
    const before = db
      .prepare<[string, string, number], Row>(
        `SELECT ${cols} FROM messages WHERE channel = ? AND ts <= ? ORDER BY ts DESC, rowid DESC LIMIT ?`,
      )
      .all(lane, at, RUN_EXPORT_BEFORE)
      .reverse();
    const after = db
      .prepare<[string, string, number], Row>(
        `SELECT ${cols} FROM messages WHERE channel = ? AND ts > ? ORDER BY ts, rowid LIMIT ?`,
      )
      .all(lane, at, RUN_EXPORT_AFTER);
    const l = src.query.laneName(lane);
    const laneName = `${l.platform} ${l.name}`;
    // Stored labels are written by code; a corrupt one is an error, never guessed.
    const label = (json: string): Visibility => visibilitySchema.parse(JSON.parse(json));
    conversation = {
      lane,
      laneName,
      messages: [...before, ...after].map((m) => ({
        id: m.id,
        ts: m.ts,
        lane,
        laneName,
        role: m.role,
        personId: m.person_id,
        text: m.text,
        visibility: label(m.visibility_json),
        runId: m.run_id,
      })),
    };
  }

  const doc: RunExportDocument = {
    exportVersion: 1,
    contractVersion: CONTRACT_VERSION,
    ...(src.query.coreVersion !== undefined ? { coreVersion: src.query.coreVersion } : {}),
    timezone: src.query.timezone,
    generatedAt: now.toISOString(),
    runId: req.runId,
    run,
    activityLog,
    trace,
    conversation,
  };
  const text = JSON.stringify(doc);
  if (Buffer.byteLength(text) > maxBytes)
    return err({
      code: 'too_large',
      message: `the run export passes ${String(maxBytes)} bytes${req.trace ? ': leave the trace out' : ''}`,
    });
  return ok(text);
}
