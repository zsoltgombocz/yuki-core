import { checkMerge, splitStatements, type DroppedStatement } from './statements.js';
import { z } from 'zod';
import {
  err,
  ok,
  type AppError,
  type Clock,
  type IdGenerator,
  type MemoryId,
  type PersonId,
  type Result,
} from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { createMindStore } from './mind-store.js';
import {
  mindForgetCandidates,
  purgeMindNodes,
  type MindForgetCandidate,
  type MindPurgeResult,
} from './mind-forget.js';
import type { MindStore } from './mind-v2.js';
import { parseJsonColumn } from './json.js';
import {
  canSee,
  isAtLeastAsStrict,
  joinTaint,
  visibilitySql,
  type Audience,
  type Taint,
  type TaintError,
} from './visibility.js';

/** Memory kinds. */
export const MEMORY_KINDS = [
  'person_fact',
  'thread',
  'curiosity',
  'promise',
  'episode',
  'segment',
  'note',
  'journal',
  'lesson',
  'today',
  'lore',
  'consent',
  /** Yuki's own discoveries about herself: interests, changed opinions, what she learned about herself. */
  'self',
  /** A short living page about a person in her own words, one per person and compartment. */
  'person_page',
] as const;
/** A memory kind. */
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** Memory status. `deleted` rows are never returned. */
export const MEMORY_STATUSES = ['open', 'done', 'archived', 'deleted'] as const;
/** A memory status. */
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** Self-journal sections. */
export const JOURNAL_SECTIONS = ['recent_days', 'lessons', 'how_i_changed'] as const;
/** A self-journal section. */
export type JournalSection = (typeof JOURNAL_SECTIONS)[number];

/** Where a memory came from. */
export const sourceRefSchema = z.strictObject({
  type: z.enum(['event', 'message', 'memory', 'run', 'file', 'url', 'attachment']),
  id: z.string().min(1),
  note: z.string().optional(),
});
/** Where a memory came from. */
export type SourceRef = z.infer<typeof sourceRefSchema>;

/** A memory entry as read through an audience-scoped query. */
export type MemoryRecord = {
  id: MemoryId;
  kind: MemoryKind;
  personId: PersonId | null;
  title: string | null;
  section: JournalSection | null;
  content: string;
  originalText: string | null;
  lang: string;
  origLang: string | null;
  visibility: Visibility;
  status: Exclude<MemoryStatus, 'deleted'>;
  sourceRefs: SourceRef[];
  declassifiedBy: string | null;
  createdAt: string;
  updatedAt: string;
  validUntil: string | null;
  /** Set on an archived entry that was merged into another one. */
  mergedInto: MemoryId | null;
  /** A thread that is a time-bound activity: its estimated end (ISO). */
  endsAt: string | null;
};

/** Who changed an entry and why; stored on the revision. */
export type ChangeMeta = { runId?: string; reason?: string };

/** The state of an entry before one change. */
export type MemoryRevision = {
  memoryId: MemoryId;
  rev: number;
  content: string;
  title: string | null;
  status: MemoryStatus;
  visibility: Visibility;
  changedByRunId: string | null;
  reason: string | null;
  ts: string;
};

/** An entry a `forget` request would remove: ids only, never content. */
export type ForgetCandidate = { id: MemoryId; kind: MemoryKind };

/** Who asks to forget and what. */
export type ForgetRequest = {
  /** The person asking. Only the owner may forget entries about others. */
  requester: PersonId;
  isOwner: boolean;
  ids?: readonly MemoryId[];
  query?: string;
  /** Most entries one request may match (default 20). */
  limit?: number;
};

/** Input of {@link MemoryRepository.write}. There is no way to pass a looser visibility. */
export type NewMemory = {
  kind: MemoryKind;
  content: string;
  personId?: PersonId;
  title?: string;
  section?: JournalSection;
  originalText?: string;
  lang?: string;
  origLang?: string;
  status?: Exclude<MemoryStatus, 'deleted'>;
  sourceRefs?: SourceRef[];
  validUntil?: string;
  /** A thread that is a time-bound activity: its estimated end (ISO). */
  endsAt?: string;
  /** Optional label that can only make the result stricter than the run's taint. */
  stricter?: Visibility;
};

/** Patch of {@link MemoryRepository.update}. */
export type MemoryPatch = {
  content?: string;
  title?: string;
  status?: Exclude<MemoryStatus, 'deleted'>;
};

/** Filter for {@link MemoryRepository.list}. */
export type MemoryFilter = {
  kinds?: readonly MemoryKind[];
  personId?: PersonId;
  statuses?: readonly Exclude<MemoryStatus, 'deleted'>[];
  section?: JournalSection;
  /** Only entries updated at or after this ISO instant. */
  updatedSince?: string;
  /** Only entries created at or after this ISO instant. */
  createdSince?: string;
  /** Only entries still valid at this ISO instant (`valid_until` empty or later). */
  validAt?: string;
  limit?: number;
  /** `asc` (default) or `desc` by update time. */
  order?: 'asc' | 'desc';
};

/** Options of {@link MemoryRepository.search}. */
export type SearchOptions = {
  kinds?: readonly MemoryKind[];
  /** Only these statuses (default: any but deleted). */
  statuses?: readonly Exclude<MemoryStatus, 'deleted'>[];
  personId?: PersonId;
  excludeIds?: readonly MemoryId[];
  limit?: number;
};

/** What a write returns: the new id and the label it was stored with, never content. */
export type WrittenMemory = { id: MemoryId; storedAs: Visibility };

/** One full-text hit. `rank` is the FTS5 bm25 value: lower is better. */
export type SearchHit = { memory: MemoryRecord; rank: number };

/** Why a memory operation failed. */
export type MemoryError =
  | TaintError
  | AppError<
      | 'memory_not_found'
      | 'memory_empty'
      | 'revision_not_found'
      | 'merge_invalid'
      | 'merge_loses_facts'
      | 'rewrite_loses_lessons'
    >;

/**
 * Memory entries. Every read takes the output audience; every
 * write takes the run's taint, which decides the stored visibility.
 */
export interface MemoryRepository {
  /** Write an entry with visibility = the run's taint (or stricter). */
  write(input: NewMemory, taint: Taint): Result<WrittenMemory, MemoryError>;
  /** Read one entry if `audience` may see it. */
  get(id: MemoryId, audience: Audience): MemoryRecord | undefined;
  /** List entries visible to `audience`. */
  list(audience: Audience, filter?: MemoryFilter): MemoryRecord[];
  /** Full-text search, ranked, filtered by `audience`. */
  search(audience: Audience, query: string, opts?: SearchOptions): SearchHit[];
  /**
   * Update an entry visible to `audience`. The new visibility is the join of
   * the old label and the run's taint: an update can only make it stricter.
   * A `lesson`, or a journal `lessons` / `how_i_changed` entry, is never
   * rewritten: a new content must keep every distinct statement (it may add
   * some or drop near-verbatim duplicates), else `rewrite_loses_lessons`.
   */
  update(
    id: MemoryId,
    patch: MemoryPatch,
    audience: Audience,
    taint: Taint,
    meta?: ChangeMeta,
  ): Result<MemoryRecord, MemoryError>;
  /**
   * Merge `sourceIds` into `targetId`: the target gets `patch`,
   * each source is archived with `merged_into = targetId`. One transaction,
   * one revision per changed entry. Nothing is deleted.
   *
   * For `person_fact`, `thread`, `self` and `lesson` entries and the journal sections
   * `lessons` and `how_i_changed`, the merged content must keep every
   * distinct statement of the target and the sources: a statement
   * may be left out only as an exact or near-exact duplicate of a kept one,
   * and each such drop is written into the revision's reason. A merge that
   * would lose a statement fails with `merge_loses_facts`.
   */
  merge(
    targetId: MemoryId,
    sourceIds: readonly MemoryId[],
    patch: MemoryPatch,
    audience: Audience,
    taint: Taint,
    meta?: ChangeMeta,
  ): Result<MemoryRecord, MemoryError>;
  /** Revisions of an entry visible to `audience`, oldest first. */
  history(id: MemoryId, audience: Audience): MemoryRevision[];
  /**
   * Restore the content, title and status of revision `rev`. The revert is a
   * revision too; the label never becomes looser than the current one. A
   * lesson (or a journal `lessons` / `how_i_changed` entry) is never reverted
   * to a content that leaves out a statement it holds now (`rewrite_loses_lessons`).
   */
  revert(
    id: MemoryId,
    rev: number,
    audience: Audience,
    taint: Taint,
    meta?: ChangeMeta,
  ): Result<MemoryRecord, MemoryError>;
  /** Soft-delete with a revision. Returns whether a live entry was deleted. */
  softDelete(id: MemoryId, meta?: ChangeMeta): boolean;
  /** Entries a forget request covers. Ids and kinds only. */
  forgetCandidates(req: ForgetRequest): ForgetCandidate[];
  /**
   * Purge entries for good: content, title, original text and every revision
   * are overwritten and the rows are marked deleted. Returns the purged ids.
   */
  purge(ids: readonly MemoryId[]): MemoryId[];
  /**
   * Mind nodes a forget request covers (about the requester unless the owner
   * asks): ids, types and the old row they mirror. The same rules as
   * {@link MemoryRepository.forgetCandidates}.
   */
  forgetMindCandidates(req: ForgetRequest): MindForgetCandidate[];
  /**
   * Remove mind nodes for good (with their events, links, people, references,
   * vectors and index entries), scrub thoughts and step thoughts derived from
   * them, and purge the old row a node mirrors (a memory entry, a share item).
   */
  purgeMind(ids: readonly string[]): MindPurgeResult;
  /**
   * The commitment in her mind to `personId` that says the same as `what`
   * (also in other words, also one done but not handed over yet), among those
   * `audience` may see. `memoryId`: the promise entry it mirrors, if any.
   */
  sameCommitment(
    personId: PersonId,
    what: string,
    audience: Audience,
  ): { id: string; status: string; memoryId: MemoryId | null } | undefined;
}

type Row = {
  id: string;
  kind: MemoryKind;
  person_id: string | null;
  title: string | null;
  section: JournalSection | null;
  content: string;
  original_text: string | null;
  lang: string;
  orig_lang: string | null;
  visibility_json: string;
  status: MemoryStatus;
  source_refs_json: string;
  declassified_by: string | null;
  created_at: string;
  updated_at: string;
  valid_until: string | null;
  merged_into: string | null;
  ends_at?: string | null;
};

type RevisionRow = {
  memory_id: string;
  rev: number;
  content: string;
  title: string | null;
  status: MemoryStatus;
  visibility_json: string;
  changed_by_run_id: string | null;
  reason: string | null;
  ts: string;
};

/** The marker that replaces purged text. */
export const PURGED_TEXT = '[forgotten]';

const sourceRefsSchema = z.array(sourceRefSchema);

/** Create the SQLite {@link MemoryRepository}. */
export function createMemoryRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): MemoryRepository {
  const toRecord = (row: Row): MemoryRecord => {
    if (row.status === 'deleted') throw new Error('deleted memory reached the mapper');
    return {
      id: row.id,
      kind: row.kind,
      personId: row.person_id,
      title: row.title,
      section: row.section,
      content: row.content,
      originalText: row.original_text,
      lang: row.lang,
      origLang: row.orig_lang,
      visibility: parseJsonColumn(
        visibilitySchema,
        row.visibility_json,
        `memories.visibility_json(${row.id})`,
      ),
      status: row.status,
      sourceRefs: parseJsonColumn(
        sourceRefsSchema,
        row.source_refs_json,
        `memories.source_refs_json(${row.id})`,
      ),
      declassifiedBy: row.declassified_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      validUntil: row.valid_until,
      mergedInto: row.merged_into,
      endsAt: row.ends_at ?? null,
    };
  };

  /** Defense in depth: the SQL filter is authoritative, this re-checks in code. */
  const guard = (records: MemoryRecord[], audience: Audience): MemoryRecord[] => {
    for (const r of records) {
      if (!canSee(r.visibility, audience)) {
        throw new Error(`visibility filter failed for memory ${r.id}`);
      }
    }
    return records;
  };

  const getAny = db.prepare<[string], Row>(
    "SELECT * FROM memories WHERE id = ? AND status != 'deleted'",
  );

  const get = (id: MemoryId, audience: Audience): MemoryRecord | undefined => {
    const v = visibilitySql('visibility_json', audience);
    const row = db
      .prepare<unknown[], Row>(
        `SELECT * FROM memories WHERE id = ? AND status != 'deleted' AND ${v.sql}`,
      )
      .get(id, ...v.params);
    return row ? guard([toRecord(row)], audience)[0] : undefined;
  };

  let mind: MindStore | undefined;
  const repo: MemoryRepository = {
    sameCommitment(personId, what, audience) {
      mind ??= createMindStore(db, deps);
      const c = mind.findCommitment(personId, what, audience);
      if (!c) return undefined;
      const ref = c.legacyRef?.startsWith('memories:') === true ? c.legacyRef.slice(9) : null;
      return { id: c.id, status: c.status, memoryId: ref };
    },
    write(input, taint) {
      if (input.content.trim() === '')
        return err({ code: 'memory_empty', message: 'memory content is empty' });
      const current = taint.current();
      if (!current.ok) return current;
      let label = current.value;
      if (input.stricter) {
        const joined = joinTaint(label, input.stricter);
        if (!joined.ok) return joined;
        label = joined.value;
      }
      if (!isAtLeastAsStrict(label, current.value))
        throw new Error('memory label looser than taint');
      const now = deps.clock.now().toISOString();
      const id = deps.ids();
      db.prepare(
        `INSERT INTO memories (id, kind, person_id, title, section, content, original_text, lang, orig_lang,
          visibility_json, status, source_refs_json, created_at, updated_at, valid_until${input.endsAt !== undefined ? ', ends_at' : ''})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${input.endsAt !== undefined ? ', ?' : ''})`,
      ).run(
        id,
        input.kind,
        input.personId ?? null,
        input.title ?? null,
        input.section ?? null,
        input.content,
        input.originalText ?? null,
        input.lang ?? 'en',
        input.origLang ?? null,
        JSON.stringify(label),
        input.status ?? 'open',
        JSON.stringify(input.sourceRefs ?? []),
        now,
        now,
        input.validUntil ?? null,
        // Only an activity thread names the column (older schemas in upgrade tests have none).
        ...(input.endsAt !== undefined ? [input.endsAt] : []),
      );
      return ok({ id, storedAs: label });
    },

    get,

    list(audience, filter = {}) {
      const v = visibilitySql('visibility_json', audience);
      const where: string[] = ["status != 'deleted'", v.sql];
      const params: unknown[] = [...v.params];
      if (filter.kinds && filter.kinds.length > 0) {
        where.push(`kind IN (${filter.kinds.map(() => '?').join(',')})`);
        params.push(...filter.kinds);
      }
      if (filter.statuses && filter.statuses.length > 0) {
        where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
        params.push(...filter.statuses);
      }
      if (filter.personId !== undefined) {
        where.push('person_id = ?');
        params.push(filter.personId);
      }
      if (filter.section !== undefined) {
        where.push('section = ?');
        params.push(filter.section);
      }
      if (filter.updatedSince !== undefined) {
        where.push('updated_at >= ?');
        params.push(filter.updatedSince);
      }
      if (filter.createdSince !== undefined) {
        where.push('created_at >= ?');
        params.push(filter.createdSince);
      }
      if (filter.validAt !== undefined) {
        where.push('(valid_until IS NULL OR valid_until > ?)');
        params.push(filter.validAt);
      }
      const order = filter.order === 'desc' ? 'DESC' : 'ASC';
      const limit = filter.limit ?? 1000;
      const rows = db
        .prepare<unknown[], Row>(
          `SELECT * FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at ${order}, seq ${order} LIMIT ?`,
        )
        .all(...params, limit);
      return guard(rows.map(toRecord), audience);
    },

    search(audience, query, opts = {}) {
      const match = toFtsQuery(query);
      if (match === undefined) return [];
      const v = visibilitySql('m.visibility_json', audience);
      const where: string[] = ['memories_fts MATCH ?', "m.status != 'deleted'", v.sql];
      const params: unknown[] = [match, ...v.params];
      if (opts.kinds && opts.kinds.length > 0) {
        where.push(`m.kind IN (${opts.kinds.map(() => '?').join(',')})`);
        params.push(...opts.kinds);
      }
      if (opts.personId !== undefined) {
        where.push('m.person_id = ?');
        params.push(opts.personId);
      }
      if (opts.statuses && opts.statuses.length > 0) {
        where.push(`m.status IN (${opts.statuses.map(() => '?').join(',')})`);
        params.push(...opts.statuses);
      }
      if (opts.excludeIds && opts.excludeIds.length > 0) {
        where.push(`m.id NOT IN (${opts.excludeIds.map(() => '?').join(',')})`);
        params.push(...opts.excludeIds);
      }
      const rows = db
        .prepare<unknown[], Row & { rank: number }>(
          `SELECT m.*, bm25(memories_fts) AS rank
           FROM memories_fts JOIN memories m ON m.seq = memories_fts.rowid
           WHERE ${where.join(' AND ')}
           ORDER BY rank ASC, m.seq ASC LIMIT ?`,
        )
        .all(...params, opts.limit ?? 50);
      const hits = rows.map((r) => ({ memory: toRecord(r), rank: r.rank }));
      guard(
        hits.map((h) => h.memory),
        audience,
      );
      return hits;
    },

    update(id, patch, audience, taint, meta = {}) {
      const existing = get(id, audience);
      if (!existing) return err({ code: 'memory_not_found', message: `no visible memory ${id}` });
      const current = taint.current();
      if (!current.ok) return current;
      const label = joinTaint(existing.visibility, current.value);
      if (!label.ok) return label;
      if (patch.content?.trim() === '')
        return err({ code: 'memory_empty', message: 'memory content is empty' });
      // Lessons are never freely rewritten: a new content keeps every distinct statement.
      let updateMeta = meta;
      if (patch.content !== undefined && isLessonLike(existing)) {
        const check = checkMerge([existing.content], patch.content);
        if (check.lost.length > 0)
          return err({
            code: 'rewrite_loses_lessons',
            message: `the new content leaves out ${String(check.lost.length)} distinct statement(s); lessons may be added to or deduplicated, never rewritten`,
          });
        const drops = describeDrops(check.dropped);
        if (drops !== '')
          updateMeta = {
            ...meta,
            reason: `${meta.reason ?? 'update'} · dropped as duplicates: ${drops}`,
          };
      }
      db.transaction(() => {
        snapshot(id, updateMeta);
        applyState(id, {
          content: patch.content ?? existing.content,
          title: patch.title ?? existing.title,
          status: patch.status ?? existing.status,
          visibility: label.value,
          mergedInto: (patch.status ?? existing.status) === 'archived' ? existing.mergedInto : null,
        });
      })();
      return ok(reread(id));
    },

    merge(targetId, sourceIds, patch, audience, taint, meta = {}) {
      const sources = [...new Set(sourceIds)].filter((s) => s !== targetId);
      if (sources.length === 0) return err({ code: 'merge_invalid', message: 'nothing to merge' });
      const target = get(targetId, audience);
      if (!target)
        return err({ code: 'memory_not_found', message: `no visible memory ${targetId}` });
      const records: MemoryRecord[] = [];
      for (const sid of sources) {
        const r = get(sid, audience);
        if (!r) return err({ code: 'memory_not_found', message: `no visible memory ${sid}` });
        records.push(r);
      }
      const current = taint.current();
      if (!current.ok) return current;
      // The merged entry carries everything it absorbed: join all labels and the taint.
      let label: Visibility = current.value;
      for (const r of [target, ...records]) {
        const j = joinTaint(label, r.visibility);
        if (!j.ok) return j;
        label = j.value;
      }
      if (patch.content?.trim() === '')
        return err({ code: 'memory_empty', message: 'memory content is empty' });
      const finalLabel = label;
      let targetMeta = meta;
      if ([target, ...records].some(keepsEveryStatement)) {
        const merged = patch.content ?? target.content;
        const check = checkMerge([target.content, ...records.map((r) => r.content)], merged);
        if (check.lost.length > 0)
          return err({
            code: 'merge_loses_facts',
            message: `the merged content leaves out ${String(check.lost.length)} distinct statement(s); a merge keeps every distinct fact`,
          });
        const kept = splitStatements(merged).length;
        const drops = describeDrops(check.dropped);
        targetMeta = {
          ...meta,
          reason: `${meta.reason ?? 'merge'} · kept ${String(kept)} distinct statement(s)${drops !== '' ? ` · dropped as duplicates: ${drops}` : ''}`,
        };
      }
      db.transaction(() => {
        snapshot(targetId, targetMeta);
        applyState(targetId, {
          content: patch.content ?? target.content,
          title: patch.title ?? target.title,
          status: patch.status ?? target.status,
          visibility: finalLabel,
          mergedInto: null,
        });
        for (const r of records) {
          snapshot(r.id, meta);
          applyState(r.id, {
            content: r.content,
            title: r.title,
            status: 'archived',
            visibility: r.visibility,
            mergedInto: targetId,
          });
        }
      })();
      return ok(reread(targetId));
    },

    history(id, audience) {
      if (!get(id, audience)) return [];
      const v = visibilitySql('visibility_json', audience);
      const rows = db
        .prepare<unknown[], RevisionRow>(
          `SELECT * FROM memory_revisions WHERE memory_id = ? AND ${v.sql} ORDER BY rev ASC`,
        )
        .all(id, ...v.params);
      const out = rows.map(toRevision);
      for (const r of out) {
        if (!canSee(r.visibility, audience))
          throw new Error(`visibility filter failed for revision ${id}#${String(r.rev)}`);
      }
      return out;
    },

    revert(id, rev, audience, taint, meta = {}) {
      const existing = get(id, audience);
      if (!existing) return err({ code: 'memory_not_found', message: `no visible memory ${id}` });
      const row = db
        .prepare<[string, number], RevisionRow>(
          'SELECT * FROM memory_revisions WHERE memory_id = ? AND rev = ?',
        )
        .get(id, rev);
      if (!row || !canSee(toRevision(row).visibility, audience))
        return err({ code: 'revision_not_found', message: `no revision ${String(rev)} of ${id}` });
      const target = toRevision(row);
      const status = target.status;
      if (status === 'deleted')
        return err({ code: 'revision_not_found', message: 'cannot revert to a deleted state' });
      // Lessons only ever grow: a revert to an older content may not drop a statement either.
      if (isLessonLike(existing)) {
        const check = checkMerge([existing.content], target.content);
        if (check.lost.length > 0)
          return err({
            code: 'rewrite_loses_lessons',
            message: `reverting to rev ${String(rev)} would leave out ${String(check.lost.length)} distinct statement(s); lessons are never rewritten`,
          });
      }
      const current = taint.current();
      if (!current.ok) return current;
      const j1 = joinTaint(existing.visibility, target.visibility);
      if (!j1.ok) return j1;
      const label = joinTaint(j1.value, current.value);
      if (!label.ok) return label;
      db.transaction(() => {
        snapshot(id, { ...meta, reason: meta.reason ?? `revert to rev ${String(rev)}` });
        applyState(id, {
          content: target.content,
          title: target.title,
          status,
          visibility: label.value,
          mergedInto: status === 'archived' ? existing.mergedInto : null,
        });
      })();
      return ok(reread(id));
    },

    softDelete(id, meta = {}) {
      return db.transaction(() => {
        if (!getAny.get(id)) return false;
        snapshot(id, meta);
        const r = db
          .prepare(
            "UPDATE memories SET status = 'deleted', updated_at = ? WHERE id = ? AND status != 'deleted'",
          )
          .run(deps.clock.now().toISOString(), id);
        return r.changes > 0;
      })();
    },

    forgetCandidates(req) {
      const limit = req.limit ?? 20;
      const where: string[] = ["m.status != 'deleted'"];
      const params: unknown[] = [];
      if (!req.isOwner) {
        where.push('m.person_id = ?');
        params.push(req.requester);
      }
      if (req.ids !== undefined) {
        if (req.ids.length === 0) return [];
        where.push(`m.id IN (${req.ids.map(() => '?').join(',')})`);
        params.push(...req.ids);
      }
      let sql: string;
      if (req.query !== undefined) {
        const match = toFtsQuery(req.query);
        if (match === undefined) return [];
        sql = `SELECT m.id, m.kind FROM memories_fts JOIN memories m ON m.seq = memories_fts.rowid
               WHERE memories_fts MATCH ? AND ${where.join(' AND ')} ORDER BY bm25(memories_fts) ASC LIMIT ?`;
        params.unshift(match);
      } else if (req.ids !== undefined) {
        sql = `SELECT m.id, m.kind FROM memories m WHERE ${where.join(' AND ')} ORDER BY m.seq LIMIT ?`;
      } else {
        return [];
      }
      return db.prepare<unknown[], ForgetCandidate>(sql).all(...params, limit);
    },

    forgetMindCandidates(req) {
      let match: string | undefined;
      if (req.query !== undefined) {
        match = toFtsQuery(req.query);
        if (match === undefined) return [];
      }
      return mindForgetCandidates(db, {
        requester: req.requester,
        isOwner: req.isOwner,
        ...(req.ids !== undefined ? { ids: req.ids } : {}),
        ...(match !== undefined ? { match } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
      });
    },

    purgeMind(ids) {
      const legacy = db.prepare<[string], { legacy_ref: string | null }>(
        'SELECT legacy_ref FROM mind_nodes WHERE id = ?',
      );
      const refs = [...new Set(ids)].map((id) => legacy.get(id)?.legacy_ref ?? null);
      let result: MindPurgeResult = { nodes: [], thoughts: 0, steps: 0, memories: [] };
      db.transaction(() => {
        result = purgeMindNodes(db, ids, PURGED_TEXT);
        const memoryIds: MemoryId[] = [];
        for (const ref of refs) {
          if (ref?.startsWith('memories:') === true) memoryIds.push(ref.slice('memories:'.length));
          else if (ref?.startsWith('share_pool:') === true)
            db.prepare('DELETE FROM share_pool WHERE id = ?').run(ref.slice('share_pool:'.length));
        }
        const kindOf = db.prepare<[string], { kind: string }>(
          "SELECT kind FROM memories WHERE id = ? AND status != 'deleted'",
        );
        const kinds = new Map(memoryIds.map((id) => [id, kindOf.get(id)?.kind]));
        for (const id of repo.purge(memoryIds))
          result.memories.push({ id, kind: kinds.get(id) ?? 'note' });
      })();
      return result;
    },

    purge(ids) {
      const now = deps.clock.now().toISOString();
      const purged: MemoryId[] = [];
      db.transaction(() => {
        for (const id of new Set(ids)) {
          const r = db
            .prepare(
              `UPDATE memories SET content = ?, title = NULL, original_text = NULL, status = 'deleted',
                 source_refs_json = '[]', updated_at = ? WHERE id = ? AND status != 'deleted'`,
            )
            .run(PURGED_TEXT, now, id);
          if (r.changes === 0) continue;
          db.prepare(
            'UPDATE memory_revisions SET content = ?, title = NULL, reason = NULL WHERE memory_id = ?',
          ).run(PURGED_TEXT, id);
          purged.push(id);
        }
      })();
      return purged;
    },
  };
  return repo;

  /** Write the current state of `id` as its next revision (inside the caller's transaction). */
  function snapshot(id: MemoryId, meta: ChangeMeta): void {
    const row = getAny.get(id);
    if (!row) throw new Error(`memory ${id} vanished`);
    const next =
      (db
        .prepare<[string], { rev: number | null }>(
          'SELECT MAX(rev) AS rev FROM memory_revisions WHERE memory_id = ?',
        )
        .get(id)?.rev ?? 0) + 1;
    db.prepare(
      `INSERT INTO memory_revisions (id, memory_id, rev, content, title, status, visibility_json,
         changed_by_run_id, reason, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      deps.ids(),
      id,
      next,
      row.content,
      row.title,
      row.status,
      row.visibility_json,
      meta.runId ?? null,
      meta.reason ?? null,
      deps.clock.now().toISOString(),
    );
  }

  function applyState(
    id: MemoryId,
    st: {
      content: string;
      title: string | null;
      status: Exclude<MemoryStatus, 'deleted'>;
      visibility: Visibility;
      mergedInto: MemoryId | null;
    },
  ): void {
    db.prepare(
      `UPDATE memories SET content = ?, title = ?, status = ?, visibility_json = ?, merged_into = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      st.content,
      st.title,
      st.status,
      JSON.stringify(st.visibility),
      st.mergedInto,
      deps.clock.now().toISOString(),
      id,
    );
  }

  function reread(id: MemoryId): MemoryRecord {
    const row = getAny.get(id);
    if (!row) throw new Error('memory vanished during update');
    return toRecord(row);
  }

  function toRevision(row: RevisionRow): MemoryRevision {
    return {
      memoryId: row.memory_id,
      rev: row.rev,
      content: row.content,
      title: row.title,
      status: row.status,
      visibility: parseJsonColumn(
        visibilitySchema,
        row.visibility_json,
        `memory_revisions.visibility_json(${row.memory_id}#${String(row.rev)})`,
      ),
      changedByRunId: row.changed_by_run_id,
      reason: row.reason,
      ts: row.ts,
    };
  }
}

/**
 * Turn free text into a safe FTS5 query: unicode word tokens, each quoted,
 * joined with OR. Returns undefined when there is nothing to search for.
 */
export function toFtsQuery(text: string): string | undefined {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!tokens) return undefined;
  const unique = [...new Set(tokens)].slice(0, 32);
  return unique.map((t) => `"${t}"`).join(' OR ');
}

/** Lessons and the durable journal sections: deduplicated only near-verbatim, never rewritten. */
function isLessonLike(r: Pick<MemoryRecord, 'kind' | 'section'>): boolean {
  return (
    r.kind === 'lesson' ||
    (r.kind === 'journal' && (r.section === 'lessons' || r.section === 'how_i_changed'))
  );
}

/** Entries whose merges must keep every distinct statement. */
function keepsEveryStatement(r: Pick<MemoryRecord, 'kind' | 'section'>): boolean {
  return r.kind === 'person_fact' || r.kind === 'thread' || r.kind === 'self' || isLessonLike(r);
}

/** Dropped duplicates as written into a revision reason. */
function describeDrops(dropped: readonly DroppedStatement[]): string {
  return dropped
    .map((d) => `"${d.statement}" = "${d.duplicateOf}" (${d.reason} ${String(d.similarity)})`)
    .join('; ');
}
