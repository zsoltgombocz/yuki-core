import { z } from 'zod';
import type { Clock } from '@yuki/kernel';
import type { Db } from './db.js';

/** pino level names by number. */
export const LOG_LEVELS = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
} as const;
export type LogLevelName = keyof typeof LOG_LEVELS;

/** One persisted structured log event. Secrets are already redacted by the logger. */
export type StoredLogEvent = {
  /** Monotonic id; also the cursor of the live tail. */
  id: number;
  time: string;
  level: LogLevelName;
  module: string | null;
  lane: string | null;
  runId: string | null;
  eventId: string | null;
  msg: string;
  /** Every other field of the line. */
  fields: Record<string, unknown>;
};

/** Filter for {@link LogStore.query}; all parts optional and combined with AND. */
export type LogFilter = {
  since?: string;
  until?: string;
  /** Minimum level. */
  level?: LogLevelName;
  module?: string;
  lane?: string;
  runId?: string;
  eventId?: string;
  /** Substring of the message or the fields (case-insensitive). */
  q?: string;
  /** Only ids above (newest-first pages use `beforeId`). */
  afterId?: number;
  beforeId?: number;
};

/** The queryable log store. Owner-only operator data: never read into a context. */
export interface LogStore {
  /** Store one pino JSON line; malformed lines are ignored. Never throws. */
  appendLine(line: string): void;
  /** Newest first, at most `limit`. */
  query(filter: LogFilter, limit: number): StoredLogEvent[];
  /** Oldest first, ids above `afterId` (live tail). */
  tail(filter: LogFilter & { afterId: number }, limit: number): StoredLogEvent[];
  /** The highest id stored (0 when empty). */
  lastId(): number;
  /** Delete events older than `days`; returns how many went. */
  prune(days: number): number;
}

const lineSchema = z.looseObject({
  level: z.union([z.string(), z.number()]),
  time: z.union([z.string(), z.number()]).optional(),
  msg: z.string().optional(),
  module: z.string().optional(),
  lane: z.string().optional(),
  run_id: z.string().optional(),
  event_id: z.string().optional(),
});

const levelName = (l: string | number): LogLevelName => {
  if (typeof l === 'string' && l in LOG_LEVELS) return l as LogLevelName;
  const n = typeof l === 'number' ? l : Number(l);
  const found = (Object.entries(LOG_LEVELS) as [LogLevelName, number][]).find(([, v]) => v === n);
  return found?.[0] ?? 'info';
};

type Row = {
  id: number;
  ts: string;
  level: string;
  module: string | null;
  lane: string | null;
  run_id: string | null;
  event_id: string | null;
  msg: string;
  fields_json: string;
};

const fieldsSchema = z.record(z.string(), z.unknown());

/** Schema of the log database; its own file, so DB backups never carry logs. */
const LOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS logs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  ts_ms       INTEGER NOT NULL,
  level       TEXT NOT NULL,
  level_num   INTEGER NOT NULL,
  module      TEXT,
  lane        TEXT,
  run_id      TEXT,
  event_id    TEXT,
  msg         TEXT NOT NULL,
  fields_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS logs_ts ON logs(ts_ms);
CREATE INDEX IF NOT EXISTS logs_run ON logs(run_id);
CREATE INDEX IF NOT EXISTS logs_event ON logs(event_id);
CREATE INDEX IF NOT EXISTS logs_lane ON logs(lane, ts_ms);
CREATE INDEX IF NOT EXISTS logs_module ON logs(module, ts_ms);
CREATE INDEX IF NOT EXISTS logs_level ON logs(level_num, ts_ms);
`;

/** The log store over its own database (`{data_dir}/logs/logs.db`, `:memory:` in tests). */
export function createLogStore(db: Db, deps: { clock: Clock }): LogStore {
  db.exec(LOG_SCHEMA);
  const insert = db.prepare(
    'INSERT INTO logs (ts, ts_ms, level, level_num, module, lane, run_id, event_id, msg, fields_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );

  const where = (f: LogFilter): { sql: string; args: (string | number)[] } => {
    const parts: string[] = [];
    const args: (string | number)[] = [];
    const add = (sql: string, ...a: (string | number)[]): void => {
      parts.push(sql);
      args.push(...a);
    };
    if (f.since !== undefined) add('ts_ms >= ?', Date.parse(f.since));
    if (f.until !== undefined) add('ts_ms < ?', Date.parse(f.until));
    if (f.level !== undefined) add('level_num >= ?', LOG_LEVELS[f.level]);
    if (f.module !== undefined) add('module = ?', f.module);
    if (f.lane !== undefined) add('lane = ?', f.lane);
    if (f.runId !== undefined) add('run_id = ?', f.runId);
    if (f.eventId !== undefined) add('event_id = ?', f.eventId);
    if (f.afterId !== undefined) add('id > ?', f.afterId);
    if (f.beforeId !== undefined) add('id < ?', f.beforeId);
    if (f.q !== undefined && f.q !== '') {
      const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      parts.push("(msg LIKE ? ESCAPE '\\' OR fields_json LIKE ? ESCAPE '\\')");
      args.push(like, like);
    }
    return { sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '', args };
  };

  const toEvent = (r: Row): StoredLogEvent => {
    const fields = fieldsSchema.safeParse(JSON.parse(r.fields_json));
    return {
      id: r.id,
      time: r.ts,
      level: levelName(r.level),
      module: r.module,
      lane: r.lane,
      runId: r.run_id,
      eventId: r.event_id,
      msg: r.msg,
      fields: fields.success ? fields.data : {},
    };
  };

  return {
    appendLine(line) {
      try {
        const parsed = lineSchema.safeParse(JSON.parse(line));
        if (!parsed.success) return;
        const { level, time, msg, module, lane, run_id, event_id, ...fields } = parsed.data;
        delete fields.pid;
        delete fields.hostname;
        const ms =
          typeof time === 'number'
            ? time
            : time !== undefined
              ? Date.parse(time)
              : deps.clock.nowMs();
        const name = levelName(level);
        insert.run(
          new Date(Number.isFinite(ms) ? ms : deps.clock.nowMs()).toISOString(),
          Number.isFinite(ms) ? ms : deps.clock.nowMs(),
          name,
          LOG_LEVELS[name],
          module ?? null,
          lane ?? null,
          run_id ?? null,
          event_id ?? null,
          msg ?? '',
          JSON.stringify(fields),
        );
      } catch {
        // A log line that cannot be stored is still on stdout; never log from here.
      }
    },
    query(filter, limit) {
      const w = where(filter);
      return db
        .prepare<(string | number)[], Row>(`SELECT * FROM logs ${w.sql} ORDER BY id DESC LIMIT ?`)
        .all(...w.args, limit)
        .map(toEvent);
    },
    tail(filter, limit) {
      const w = where(filter);
      return db
        .prepare<(string | number)[], Row>(`SELECT * FROM logs ${w.sql} ORDER BY id ASC LIMIT ?`)
        .all(...w.args, limit)
        .map(toEvent);
    },
    lastId() {
      return db.prepare<[], { id: number | null }>('SELECT max(id) AS id FROM logs').get()?.id ?? 0;
    },
    prune(days) {
      return db
        .prepare('DELETE FROM logs WHERE ts_ms < ?')
        .run(deps.clock.nowMs() - days * 86_400_000).changes;
    },
  };
}
