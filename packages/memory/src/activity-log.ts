import type { Clock } from '@yuki/kernel';
import { redactSecrets } from '@yuki/kernel';
import type { Db } from './db.js';

/** Activity log categories. */
export const ACTIVITY_LOG_CATEGORIES = [
  'heartbeat',
  'result',
  'decision',
  'memory',
  'tools',
  'user_tools',
  'cost',
  'alert',
  'nightly',
  'backup',
] as const;
export type ActivityLogCategory = (typeof ACTIVITY_LOG_CATEGORIES)[number];

/** One activity log line as stored. Never private content: counts, ids, lane names. */
export type ActivityLogEntry = {
  id: number;
  time: string;
  category: ActivityLogCategory;
  type: string;
  lane: string | null;
  runId: string | null;
  text: string;
  /** Viewer deep link, when `observability.viewer_base_url` is set. */
  link: string | null;
};

/** Filter of {@link ActivityLogRepository.query}. */
export type ActivityLogFilter = {
  since?: string;
  until?: string;
  lane?: string;
  category?: ActivityLogCategory;
  runId?: string;
  q?: string;
  beforeId?: number;
};

/** Stored activity log lines; the Discord activity log channel is fed from here. */
export interface ActivityLogRepository {
  append(e: Omit<ActivityLogEntry, 'id' | 'time'>): ActivityLogEntry;
  /** Newest first. */
  query(filter: ActivityLogFilter, limit: number): ActivityLogEntry[];
  prune(days: number): number;
  /** Entries with an id above `afterId`, oldest first (for delivery). */
  after(afterId: number, limit: number): ActivityLogEntry[];
  /** The highest entry id, 0 when empty. */
  lastId(): number;
  /** The last id delivered to a target (`activity_log`, `alerts`), or undefined before the first delivery. */
  cursor(target: string): number | undefined;
  setCursor(target: string, lastId: number): void;
}

type Row = {
  id: number;
  ts: string;
  category: ActivityLogCategory;
  type: string;
  lane: string | null;
  run_id: string | null;
  text: string;
  link: string | null;
};

function toEntry(r: Row): ActivityLogEntry {
  return {
    id: r.id,
    time: r.ts,
    category: r.category,
    type: r.type,
    lane: r.lane,
    runId: r.run_id,
    text: r.text,
    link: r.link,
  };
}

/** The activity log repository over `activity_log_entries` (migration 0005) and `activity_log_delivery` (0007). */
export function createNaploRepository(db: Db, deps: { clock: Clock }): ActivityLogRepository {
  const insert = db.prepare(
    'INSERT INTO activity_log_entries (ts, ts_ms, category, type, lane, run_id, text, link) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  return {
    append(e) {
      const time = deps.clock.now().toISOString();
      const text = redactSecrets(e.text);
      const r = insert.run(
        time,
        deps.clock.nowMs(),
        e.category,
        e.type,
        e.lane,
        e.runId,
        text,
        e.link,
      );
      return { ...e, text, id: Number(r.lastInsertRowid), time };
    },
    after(afterId, limit) {
      return db
        .prepare<[number, number], Row>(
          'SELECT * FROM activity_log_entries WHERE id > ? ORDER BY id ASC LIMIT ?',
        )
        .all(afterId, limit)
        .map(toEntry);
    },
    lastId() {
      return (
        db
          .prepare<[], { id: number | null }>('SELECT max(id) AS id FROM activity_log_entries')
          .get()?.id ?? 0
      );
    },
    cursor(target) {
      return db
        .prepare<[string], { last_id: number }>(
          'SELECT last_id FROM activity_log_delivery WHERE target = ?',
        )
        .get(target)?.last_id;
    },
    setCursor(target, lastId) {
      db.prepare(
        'INSERT INTO activity_log_delivery (target, last_id) VALUES (?, ?) ON CONFLICT(target) DO UPDATE SET last_id = excluded.last_id',
      ).run(target, lastId);
    },
    query(f, limit) {
      const parts: string[] = [];
      const args: (string | number)[] = [];
      const add = (sql: string, ...a: (string | number)[]): void => {
        parts.push(sql);
        args.push(...a);
      };
      if (f.since !== undefined) add('ts_ms >= ?', Date.parse(f.since));
      if (f.until !== undefined) add('ts_ms < ?', Date.parse(f.until));
      if (f.lane !== undefined) add('lane = ?', f.lane);
      if (f.category !== undefined) add('category = ?', f.category);
      if (f.runId !== undefined) add('run_id = ?', f.runId);
      if (f.beforeId !== undefined) add('id < ?', f.beforeId);
      if (f.q !== undefined && f.q !== '')
        add("text LIKE ? ESCAPE '\\'", `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const sql = `SELECT * FROM activity_log_entries ${parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
      return db
        .prepare<(string | number)[], Row>(sql)
        .all(...args, limit)
        .map(toEntry);
    },
    prune(days) {
      return db
        .prepare('DELETE FROM activity_log_entries WHERE ts_ms < ?')
        .run(deps.clock.nowMs() - days * 86_400_000).changes;
    },
  };
}
