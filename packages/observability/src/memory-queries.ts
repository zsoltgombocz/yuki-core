import { visibilitySchema, type Visibility } from '@yuki/events';
import { toFtsQuery, type Db } from '@yuki/memory';
import type { MemoryDetail, MemoryItem } from './contracts.js';

/**
 * Memory reads for the owner (the API and `yukictl memory`): every
 * compartment, each entry with its visibility label. Deleted entries are
 * never returned.
 */

/** Filter of {@link queryMemories}. */
export type MemoryQuery = {
  /** Full-text search; best match first. Without it, newest first. */
  q?: string;
  kind?: string;
  /** Kinds left out. */
  excludeKinds?: string[];
  /** Person ids (already resolved from names). */
  persons?: string[];
  status?: 'open' | 'done' | 'archived';
};

type Row = {
  id: string;
  kind: string;
  person_id: string | null;
  person_name: string | null;
  title: string | null;
  section: string | null;
  content: string;
  status: MemoryItem['status'];
  visibility_json: string;
  created_at: string;
  updated_at: string;
  revisions: number;
  ends_at?: string | null;
};

type RevisionRow = {
  rev: number;
  content: string;
  title: string | null;
  status: string;
  visibility_json: string;
  changed_by_run_id: string | null;
  reason: string | null;
  ts: string;
};

/** A stored label; an unreadable one is shown as private to nobody, never as public. */
export function labelOf(text: string): Visibility {
  try {
    const r = visibilitySchema.safeParse(JSON.parse(text));
    return r.success ? r.data : { kind: 'private', audience: [] };
  } catch {
    return { kind: 'private', audience: [] };
  }
}

const SELECT = `SELECT m.id, m.kind, m.person_id, p.display_name AS person_name, m.title, m.section, m.content,
  m.status, m.visibility_json, m.created_at, m.updated_at, m.ends_at,
  (SELECT count(*) FROM memory_revisions r WHERE r.memory_id = m.id) AS revisions
  FROM memories m LEFT JOIN persons p ON p.id = m.person_id`;

const toItem = (r: Row): MemoryItem => ({
  id: r.id,
  kind: r.kind,
  personId: r.person_id,
  personName: r.person_name,
  title: r.title,
  section: r.section,
  content: r.content,
  status: r.status,
  visibility: labelOf(r.visibility_json),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  revisions: r.revisions,
  endsAt: r.ends_at ?? null,
});

/** Memories matching a filter; `limit + 1` rows tell whether there is a next page. */
export function queryMemories(db: Db, f: MemoryQuery, offset: number, limit: number): MemoryItem[] {
  const parts = ["m.status != 'deleted'"];
  const args: (string | number)[] = [];
  const add = (sql: string, ...a: (string | number)[]): void => {
    parts.push(sql);
    args.push(...a);
  };
  if (f.kind !== undefined) add('m.kind = ?', f.kind);
  if (f.status !== undefined) add('m.status = ?', f.status);
  if (f.excludeKinds && f.excludeKinds.length > 0)
    add(`m.kind NOT IN (${f.excludeKinds.map(() => '?').join(',')})`, ...f.excludeKinds);
  if (f.persons) add(`m.person_id IN (${f.persons.map(() => '?').join(',')})`, ...f.persons);
  if (f.q !== undefined) {
    const match = toFtsQuery(f.q);
    if (match === undefined) return [];
    return db
      .prepare<(string | number)[], Row>(
        `${SELECT} JOIN memories_fts ON memories_fts.rowid = m.seq
         WHERE memories_fts MATCH ? AND ${parts.join(' AND ')}
         ORDER BY bm25(memories_fts) ASC, m.seq DESC LIMIT ? OFFSET ?`,
      )
      .all(match, ...args, limit, offset)
      .map(toItem);
  }
  return db
    .prepare<(string | number)[], Row>(
      `${SELECT} WHERE ${parts.join(' AND ')} ORDER BY m.updated_at DESC, m.seq DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, offset)
    .map(toItem);
}

/** One memory as a list item; undefined when unknown or deleted. */
export function readMemoryItem(db: Db, id: string): MemoryItem | undefined {
  const r = db.prepare<[string], Row>(`${SELECT} WHERE m.id = ? AND m.status != 'deleted'`).get(id);
  return r ? toItem(r) : undefined;
}

/** One memory with its revisions, newest first; undefined when unknown or deleted. */
export function readMemoryDetail(db: Db, id: string): MemoryDetail | undefined {
  const memory = readMemoryItem(db, id);
  if (!memory) return undefined;
  const revisions = db
    .prepare<[string], RevisionRow>(
      'SELECT rev, content, title, status, visibility_json, changed_by_run_id, reason, ts FROM memory_revisions WHERE memory_id = ? ORDER BY rev DESC',
    )
    .all(id)
    .map((r) => ({
      rev: r.rev,
      content: r.content,
      title: r.title,
      status: r.status,
      visibility: labelOf(r.visibility_json),
      changedByRunId: r.changed_by_run_id,
      reason: r.reason,
      ts: r.ts,
    }));
  return { memory, revisions };
}
