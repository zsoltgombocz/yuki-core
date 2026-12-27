import {
  err,
  ok,
  type AppError,
  type Clock,
  type IdGenerator,
  type PersonId,
  type Result,
} from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import {
  canSee,
  createTaint,
  joinTaint,
  visibilitySql,
  type Audience,
  type Taint,
  type TaintError,
} from './visibility.js';
import { z } from 'zod';
import {
  mindEdgeKindSchema,
  mindNodeTypeSchema,
  phaseOf,
  type MindEdgeKind,
  type MindNodePerson,
  type MindNodeType,
  type MindPhase,
} from './mind-v2.js';

/** Where a node came from. */
export type MindOrigin =
  'conversation' | 'reading' | 'own_thought' | 'spark' | 'owner' | 'builtin' | 'migrated';

/** One node, as read through an audience. */
export type MindNode = {
  id: string;
  type: MindNodeType;
  title: string;
  body: string;
  status: string;
  /** Itch, confidence or strength (0–1); null where the type has none. */
  score: number | null;
  data: Record<string, unknown>;
  visibility: Visibility;
  origin: MindOrigin;
  personId: PersonId | null;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
  lastTouchedAt: string;
  /*
   * The fields below are always filled by the store. They are optional only so
   * nodes built by hand (tests, stubs) stay valid.
   */
  /** Where it stands across types (derived from the status). */
  phase?: MindPhase;
  /** When it is due (commitments, asks). */
  dueAt?: string | null;
  /** When it ends (situations). */
  endsAt?: string | null;
  /** When it was handed over (deliverables, commitments). */
  deliveredAt?: string | null;
  /** Stored activation (0–1) at `activatedAt`; it decays with the type's half-life. */
  activation?: number;
  activatedAt?: string | null;
  /** The person or conversation episode it comes from. */
  groundId?: string | null;
  /** The old store row it was migrated or mirrored from (`memories:<id>`). */
  legacyRef?: string | null;
  /** The people it is about, owed to, from, or meant for. */
  people?: MindNodePerson[];
};

/** One edge, as read through an audience. */
export type MindEdge = {
  id: string;
  fromId: string;
  toId: string;
  kind: MindEdgeKind;
  uses: number;
  visibility: Visibility;
  createdAt: string;
  lastUsedAt: string;
};

/** One short thought of the inner stream. */
export type Thought = {
  id: string;
  ts: string;
  text: string;
  mood: string | null;
  nodeIds: string[];
  runId: string | null;
  visibility: Visibility;
  /** Outward (the world, people, something read) or inward (herself); null when not recorded. */
  facing: ThoughtFacing | null;
};

/** Which way a thought turned. */
export type ThoughtFacing = 'inward' | 'outward';

/** A new node. Its label is the run's taint: never looser than what it was made from. */
export type NewMindNode = {
  type: MindNodeType;
  title: string;
  body?: string;
  status: string;
  score?: number | null;
  data?: Record<string, unknown>;
  origin: MindOrigin;
  personId?: PersonId;
  runId?: string;
  /** A major change for the timeline (a new opinion, a project started): what happened, briefly. */
  timeline?: string;
  dueAt?: string;
  endsAt?: string;
  groundId?: string;
  /** Starting activation (0–1); default 0. */
  activation?: number;
  people?: readonly MindNodePerson[];
};

/** A change to a node; the event keeps the previous values. */
export type MindNodePatch = {
  title?: string;
  body?: string;
  status?: string;
  score?: number | null;
  data?: Record<string, unknown>;
};

/** Who changed a node and why. */
export type MindChangeMeta = {
  runId?: string;
  reason?: string;
  /** The event type (default `updated`; `score` / `status` when only that changed). */
  event?: string;
  /** A major change for the timeline (an opinion changed, a project finished): what happened, briefly. */
  timeline?: string;
  /** More fields for the event (e.g. who made a content move); ids and codes, never secrets. */
  detail?: Record<string, unknown>;
};

/** Errors of the mind store. */
export type MindError = TaintError | AppError<'not_found'>;

/**
 * The mind graph store: nodes, edges, the append-only event log and the
 * thoughts. Every read takes an {@link Audience}; every write takes the run's
 * taint (a node's label can only get stricter). Every node change is an event
 * holding the new and the previous values, so it can be reverted and replayed.
 */
export interface MindRepository {
  /** Create a node; returns its id (read it back through an audience). */
  createNode(input: NewMindNode, taint: Taint): Result<{ id: string }, MindError>;
  updateNode(
    id: string,
    patch: MindNodePatch,
    audience: Audience,
    taint: Taint,
    meta?: MindChangeMeta,
  ): Result<MindNode, MindError>;
  get(id: string, audience: Audience): MindNode | undefined;
  /**
   * Append an event to a node's log without changing the node (e.g. an approval
   * recorded beside it). The event carries the node's own label.
   */
  logEvent(
    id: string,
    type: string,
    data: Record<string, unknown>,
    runId?: string,
  ): Result<{ id: number }, MindError>;
  /**
   * Only the node's visibility label, never its content: lets a run write back to
   * its own node after the node's label narrowed while the run was away (the write
   * joins labels, so it never widens who may see the node).
   */
  labelOf(id: string): Visibility | undefined;
  list(
    audience: Audience,
    filter?: {
      types?: readonly MindNodeType[];
      statuses?: readonly string[];
      personId?: PersonId | null;
      order?: 'score' | 'touched' | 'created';
      limit?: number;
    },
  ): MindNode[];
  /**
   * Link two nodes (idempotent: an existing link is used once more). The edge
   * carries the join of both ends and the run's label; when they share nobody
   * no edge is made and the returned id is empty.
   */
  link(
    fromId: string,
    toId: string,
    kind: MindEdgeKind,
    taint: Taint,
    runId?: string,
  ): { id: string };
  /** Edges touching any of `ids` that the audience may see. */
  edgesOf(ids: readonly string[], audience: Audience): MindEdge[];
  /** Write a thought with the run's taint. */
  addThought(
    input: {
      text: string;
      mood?: string;
      nodeIds?: readonly string[];
      runId?: string;
      facing?: ThoughtFacing;
    },
    taint: Taint,
  ): Result<{ id: string }, TaintError>;
  /** The newest thoughts the audience may see, newest first. */
  recentThoughts(audience: Audience, limit: number, sinceMs?: number): Thought[];
  /** Delete thoughts older than `beforeMs`; returns how many. */
  pruneThoughts(beforeMs: number): number;
  /**
   * Maintenance over every compartment (no content leaves the store): set each
   * node of `type` and `status` to the score `next` returns (null: unchanged),
   * each change an event with the reason. Returns how many changed.
   */
  rescore(
    type: MindNodeType,
    status: string,
    next: (n: {
      score: number | null;
      data: Record<string, unknown>;
      lastTouchedAt: string;
    }) => number | null,
    reason: string,
  ): number;
  /**
   * Keep at most `max` nodes of `type` with status `open` (per compartment
   * label): the lowest-scored beyond it get `status` with the reason. Returns how many.
   */
  trimOpen(type: MindNodeType, max: number, status: string, reason: string): number;
  /**
   * The owner undoes one node event: a change gets its previous values back,
   * a creation archives the node. The undo is itself an event (`reverted`,
   * naming the event it undid), so nothing is lost. Link and thought events
   * cannot be undone this way.
   */
  revertEvent(eventId: number): Result<{ nodeId: string; event: string }, MindRevertError>;
}

/** Why an event could not be undone. */
export type MindRevertError = AppError<'not_found' | 'not_revertible'>;

type NodeRow = {
  id: string;
  type: MindNodeType;
  title: string;
  body: string;
  status: string;
  score: number | null;
  data_json: string;
  visibility_json: string;
  origin: MindOrigin;
  person_id: string | null;
  run_id: string | null;
  created_at: string;
  updated_at: string;
  last_touched_at: string;
  phase?: MindPhase;
  due_at?: string | null;
  ends_at?: string | null;
  delivered_at?: string | null;
  activation?: number;
  activated_at?: string | null;
  ground_id?: string | null;
  legacy_ref?: string | null;
};

type EdgeRow = {
  id: string;
  from_id: string;
  to_id: string;
  kind: MindEdgeKind;
  uses: number;
  visibility_json: string;
  created_at: string;
  last_used_at: string;
};

type ThoughtRow = {
  id: string;
  ts: string;
  text: string;
  mood: string | null;
  node_ids_json: string;
  run_id: string | null;
  visibility_json: string;
  facing?: string | null;
};

const dataSchema = z.record(z.string(), z.unknown());
const idsSchema = z.array(z.string());

const toNode = (r: NodeRow): MindNode => ({
  id: r.id,
  type: r.type,
  title: r.title,
  body: r.body,
  status: r.status,
  score: r.score,
  data: parseJsonColumn(dataSchema, r.data_json, 'mind_nodes.data_json'),
  visibility: parseJsonColumn(visibilitySchema, r.visibility_json, 'mind_nodes.visibility_json'),
  origin: r.origin,
  personId: r.person_id,
  runId: r.run_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastTouchedAt: r.last_touched_at,
  phase: r.phase ?? phaseOf(r.type, r.status),
  dueAt: r.due_at ?? null,
  endsAt: r.ends_at ?? null,
  deliveredAt: r.delivered_at ?? null,
  activation: r.activation ?? 0,
  activatedAt: r.activated_at ?? null,
  groundId: r.ground_id ?? null,
  legacyRef: r.legacy_ref ?? null,
  people: [],
});

const peopleTables = new WeakSet<Db>();
/** Whether the people table exists yet (a database migrated part of the way has none). */
function hasPeopleTable(db: Db): boolean {
  if (peopleTables.has(db)) return true;
  const found = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mind_node_people'")
    .get();
  if (found !== undefined) peopleTables.add(db);
  return found !== undefined;
}

/** Fill in the people of nodes read from the table (one query). */
export function attachPeople(db: Db, nodes: MindNode[]): MindNode[] {
  if (nodes.length === 0 || !hasPeopleTable(db)) return nodes;
  const rows = db
    .prepare<string[], { node_id: string; person_id: string; role: MindNodePerson['role'] }>(
      `SELECT node_id, person_id, role FROM mind_node_people WHERE node_id IN (${nodes.map(() => '?').join(',')})
       ORDER BY rowid`,
    )
    .all(...nodes.map((n) => n.id));
  const by = new Map<string, MindNodePerson[]>();
  for (const r of rows) {
    const l = by.get(r.node_id) ?? [];
    l.push({ personId: r.person_id, role: r.role });
    by.set(r.node_id, l);
  }
  for (const n of nodes) n.people = by.get(n.id) ?? [];
  return nodes;
}

/** Map a raw `mind_nodes` row (for the store's own queries). */
export function mindNodeFromRow(r: unknown): MindNode {
  return toNode(r as NodeRow);
}

const toEdge = (r: EdgeRow): MindEdge => ({
  id: r.id,
  fromId: r.from_id,
  toId: r.to_id,
  kind: r.kind,
  uses: r.uses,
  visibility: parseJsonColumn(visibilitySchema, r.visibility_json, 'mind_edges.visibility_json'),
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});

const toThought = (r: ThoughtRow): Thought => ({
  id: r.id,
  ts: r.ts,
  text: r.text,
  mood: r.mood,
  nodeIds: parseJsonColumn(idsSchema, r.node_ids_json, 'thoughts.node_ids_json'),
  runId: r.run_id,
  visibility: parseJsonColumn(visibilitySchema, r.visibility_json, 'thoughts.visibility_json'),
  facing: r.facing === 'inward' || r.facing === 'outward' ? r.facing : null,
});

const clampScore = (s: number | null | undefined): number | null =>
  s === undefined || s === null ? null : Math.min(1, Math.max(0, s));

/** Create the SQLite {@link MindRepository}. */
export function createMindRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): MindRepository {
  const now = (): { iso: string; ms: number } => {
    const ms = deps.clock.nowMs();
    return { iso: new Date(ms).toISOString(), ms };
  };
  const event = db.prepare(
    'INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const rowOf = db.prepare<[string], NodeRow>('SELECT * FROM mind_nodes WHERE id = ?');
  const addPerson = {
    run: (nodeId: string, personId: string, role: string, at: string): void => {
      db.prepare(
        'INSERT OR IGNORE INTO mind_node_people (node_id, person_id, role, created_at) VALUES (?, ?, ?, ?)',
      ).run(nodeId, personId, role, at);
    },
  };
  const edgeRow = db.prepare<[string, string, string], EdgeRow>(
    'SELECT * FROM mind_edges WHERE from_id = ? AND to_id = ? AND kind = ?',
  );

  return {
    createNode(input, taint) {
      // The table takes any text: the type is decided here.
      mindNodeTypeSchema.parse(input.type);
      const label = taint.current();
      if (!label.ok) return label;
      const t = now();
      const id = deps.ids();
      const score = clampScore(input.score);
      const vis = JSON.stringify(label.value);
      db.transaction(() => {
        db.prepare(
          `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
             person_id, run_id, created_at, updated_at, last_touched_at, phase, due_at, ends_at, ground_id,
             activation, activated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.type,
          input.title.slice(0, 120),
          (input.body ?? '').slice(0, 2000),
          input.status,
          score,
          JSON.stringify(input.data ?? {}),
          vis,
          input.origin,
          input.personId ?? null,
          input.runId ?? null,
          t.iso,
          t.iso,
          t.iso,
          phaseOf(input.type, input.status),
          input.dueAt ?? null,
          input.endsAt ?? null,
          input.groundId ?? null,
          Math.min(1, Math.max(0, input.activation ?? 0)),
          input.activation !== undefined ? t.iso : null,
        );
        for (const p of input.people ?? []) addPerson.run(id, p.personId, p.role, t.iso);
        event.run(
          t.iso,
          t.ms,
          id,
          'created',
          JSON.stringify({
            type: input.type,
            title: input.title.slice(0, 120),
            status: input.status,
            score,
            ...(input.timeline !== undefined ? { timeline: input.timeline.slice(0, 200) } : {}),
          }),
          input.runId ?? null,
          vis,
        );
      })();
      return ok({ id });
    },

    updateNode(id, patch, audience, taint, meta = {}) {
      const row = rowOf.get(id);
      if (!row) return err({ code: 'not_found', message: `no node ${id}` });
      const before = toNode(row);
      if (!canSee(before.visibility, audience))
        return err({ code: 'not_found', message: `no node ${id}` });
      const runLabel = taint.current();
      if (!runLabel.ok) return runLabel;
      const label = joinTaint(before.visibility, runLabel.value);
      if (!label.ok) return label;
      const next = {
        title: patch.title?.slice(0, 120) ?? before.title,
        body: patch.body?.slice(0, 2000) ?? before.body,
        status: patch.status ?? before.status,
        score: patch.score === undefined ? before.score : clampScore(patch.score),
        data: patch.data ?? before.data,
      };
      const changed: Record<string, unknown> = {};
      const prev: Record<string, unknown> = {};
      for (const k of ['title', 'body', 'status', 'score'] as const)
        if (next[k] !== before[k]) {
          changed[k] = next[k];
          prev[k] = before[k];
        }
      if (patch.data !== undefined && JSON.stringify(patch.data) !== JSON.stringify(before.data)) {
        changed.data = patch.data;
        prev.data = before.data;
      }
      const t = now();
      const vis = JSON.stringify(label.value);
      const keys = Object.keys(changed);
      const type =
        meta.event ??
        (keys.length === 1 && (keys[0] === 'score' || keys[0] === 'status') ? keys[0] : 'updated');
      db.transaction(() => {
        db.prepare(
          `UPDATE mind_nodes SET title = ?, body = ?, status = ?, score = ?, data_json = ?, visibility_json = ?,
             updated_at = ?, last_touched_at = ?, phase = ? WHERE id = ?`,
        ).run(
          next.title,
          next.body,
          next.status,
          next.score,
          JSON.stringify(next.data),
          vis,
          t.iso,
          t.iso,
          phaseOf(before.type, next.status),
          id,
        );
        if (keys.length > 0)
          event.run(
            t.iso,
            t.ms,
            id,
            type,
            JSON.stringify({
              ...changed,
              prev,
              ...(meta.reason ? { reason: meta.reason.slice(0, 300) } : {}),
              ...(meta.timeline !== undefined ? { timeline: meta.timeline.slice(0, 200) } : {}),
              ...(meta.detail ?? {}),
            }),
            meta.runId ?? null,
            vis,
          );
      })();
      const after = rowOf.get(id);
      if (!after) return err({ code: 'not_found', message: `node ${id} vanished` });
      return ok(attachPeople(db, [toNode(after)])[0] ?? toNode(after));
    },

    logEvent(id, type, data, runId) {
      const row = rowOf.get(id);
      if (!row) return err({ code: 'not_found', message: `no node ${id}` });
      const t = now();
      const r = event.run(
        t.iso,
        t.ms,
        id,
        type,
        JSON.stringify(data),
        runId ?? null,
        row.visibility_json,
      );
      return ok({ id: Number(r.lastInsertRowid) });
    },

    labelOf(id) {
      const row = rowOf.get(id);
      return row ? toNode(row).visibility : undefined;
    },

    get(id, audience) {
      const row = rowOf.get(id);
      if (!row) return undefined;
      const n = toNode(row);
      return canSee(n.visibility, audience) ? attachPeople(db, [n])[0] : undefined;
    },

    list(audience, filter = {}) {
      const v = visibilitySql('visibility_json', audience);
      const where = [v.sql];
      const params: (string | number)[] = [...v.params];
      if (filter.types && filter.types.length > 0) {
        where.push(`type IN (${filter.types.map(() => '?').join(',')})`);
        params.push(...filter.types);
      }
      if (filter.statuses && filter.statuses.length > 0) {
        where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
        params.push(...filter.statuses);
      }
      if (filter.personId !== undefined) {
        if (filter.personId === null) where.push('person_id IS NULL');
        else {
          where.push('person_id = ?');
          params.push(filter.personId);
        }
      }
      const order =
        filter.order === 'touched'
          ? 'last_touched_at DESC'
          : filter.order === 'created'
            ? 'created_at ASC'
            : 'score DESC, last_touched_at DESC';
      params.push(filter.limit ?? 200);
      const nodes = db
        .prepare<(string | number)[], NodeRow>(
          `SELECT * FROM mind_nodes WHERE ${where.join(' AND ')} ORDER BY ${order}, rowid LIMIT ?`,
        )
        .all(...params)
        .map(toNode);
      return attachPeople(db, nodes);
    },

    link(fromId, toId, kind, taint, runId) {
      mindEdgeKindSchema.parse(kind);
      const t = now();
      const existing = edgeRow.get(fromId, toId, kind);
      if (existing) {
        db.prepare('UPDATE mind_edges SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(
          t.iso,
          existing.id,
        );
        return { id: existing.id };
      }
      // An edge is as strict as its stricter end and the run. Ends (or a run)
      // that share nobody make no edge: it could only widen one of them.
      const ends = [rowOf.get(fromId), rowOf.get(toId)]
        .filter((r): r is NodeRow => r !== undefined)
        .map((r) => toNode(r).visibility);
      const run = taint.current();
      if (!run.ok) return { id: '' };
      let label: Visibility = { kind: 'public' };
      for (const l of [...ends, run.value]) {
        const j = joinTaint(label, l);
        if (!j.ok) return { id: '' };
        label = j.value;
      }
      const id = deps.ids();
      const vis = JSON.stringify(label);
      db.transaction(() => {
        db.prepare(
          'INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
        ).run(id, fromId, toId, kind, vis, t.iso, t.iso);
        event.run(
          t.iso,
          t.ms,
          fromId,
          'linked',
          JSON.stringify({ to: toId, kind }),
          runId ?? null,
          vis,
        );
      })();
      return { id };
    },

    edgesOf(ids, audience) {
      if (ids.length === 0) return [];
      const v = visibilitySql('visibility_json', audience);
      const marks = ids.map(() => '?').join(',');
      return db
        .prepare<string[], EdgeRow>(
          `SELECT * FROM mind_edges WHERE (from_id IN (${marks}) OR to_id IN (${marks})) AND ${v.sql}`,
        )
        .all(...ids, ...ids, ...v.params)
        .map(toEdge);
    },

    addThought(input, taint) {
      const label = taint.current();
      if (!label.ok) return label;
      const t = now();
      const id = deps.ids();
      const vis = JSON.stringify(label.value);
      const nodeIds = [...(input.nodeIds ?? [])];
      db.transaction(() => {
        db.prepare(
          'INSERT INTO thoughts (id, ts, ts_ms, text, mood, node_ids_json, run_id, visibility_json, facing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          id,
          t.iso,
          t.ms,
          input.text.slice(0, 400),
          input.mood ?? null,
          JSON.stringify(nodeIds),
          input.runId ?? null,
          vis,
          input.facing ?? null,
        );
        event.run(
          t.iso,
          t.ms,
          nodeIds[0] ?? null,
          'thought',
          JSON.stringify({ thought: id, nodes: nodeIds }),
          input.runId ?? null,
          vis,
        );
      })();
      return ok({ id });
    },

    recentThoughts(audience, limit, sinceMs) {
      const v = visibilitySql('visibility_json', audience);
      return db
        .prepare<(string | number)[], ThoughtRow>(
          `SELECT * FROM thoughts WHERE ${v.sql} AND ts_ms >= ? ORDER BY ts_ms DESC, rowid DESC LIMIT ?`,
        )
        .all(...v.params, sinceMs ?? 0, limit)
        .map(toThought);
    },

    pruneThoughts(beforeMs) {
      return db.prepare('DELETE FROM thoughts WHERE ts_ms < ?').run(beforeMs).changes;
    },

    revertEvent(eventId) {
      const e = db
        .prepare<[number], { id: number; node_id: string | null; type: string; data_json: string }>(
          'SELECT id, node_id, type, data_json FROM mind_events WHERE id = ?',
        )
        .get(eventId);
      if (!e) return err({ code: 'not_found', message: `no event ${String(eventId)}` });
      if (
        e.node_id === null ||
        e.type === 'reverted' ||
        e.type === 'linked' ||
        e.type === 'thought'
      )
        return err({
          code: 'not_revertible',
          message: `event ${String(eventId)} (${e.type}) cannot be undone`,
        });
      const row = rowOf.get(e.node_id);
      if (!row) return err({ code: 'not_found', message: `no node ${e.node_id}` });
      const node = toNode(row);
      // A content item changes only through its own moves (versions, approvals,
      // publications): an undo here could bring back a revoked approval's state.
      if (node.type === 'content')
        return err({
          code: 'not_revertible',
          message: `event ${String(eventId)} belongs to a content item: change it on the content page`,
        });
      let data: Record<string, unknown>;
      try {
        data = z.record(z.string(), z.unknown()).parse(JSON.parse(e.data_json));
      } catch {
        return err({
          code: 'not_revertible',
          message: `event ${String(eventId)} has no readable values`,
        });
      }
      const patch: MindNodePatch = {};
      if (e.type === 'created') patch.status = 'archived';
      else {
        const prev = z.record(z.string(), z.unknown()).safeParse(data.prev);
        if (!prev.success || Object.keys(prev.data).length === 0)
          return err({
            code: 'not_revertible',
            message: `event ${String(eventId)} kept no previous values`,
          });
        const p = prev.data;
        if (typeof p.title === 'string') patch.title = p.title;
        if (typeof p.body === 'string') patch.body = p.body;
        if (typeof p.status === 'string') patch.status = p.status;
        if (typeof p.score === 'number' || p.score === null) patch.score = p.score;
        const d = z.record(z.string(), z.unknown()).safeParse(p.data);
        if (d.success) patch.data = d.data;
      }
      // The owner's undo keeps the node's own label: it neither widens nor narrows who may see it.
      const label = node.visibility;
      const r = this.updateNode(node.id, patch, label, createTaint(label), {
        event: 'reverted',
        reason: `the owner undid event ${String(eventId)} (${e.type})`,
      });
      if (!r.ok) return err({ code: 'not_found', message: r.error.message });
      return ok({ nodeId: node.id, event: e.type });
    },

    rescore(type, status, next, reason) {
      const rows = db
        .prepare<[string, string], NodeRow>(
          'SELECT * FROM mind_nodes WHERE type = ? AND status = ?',
        )
        .all(type, status);
      const t = now();
      let changed = 0;
      db.transaction(() => {
        for (const r of rows) {
          const n = toNode(r);
          const v = next({ score: n.score, data: n.data, lastTouchedAt: n.lastTouchedAt });
          if (v === null) continue;
          const score = clampScore(v);
          if (score === n.score) continue;
          // Maintenance does not count as touching the node.
          db.prepare('UPDATE mind_nodes SET score = ?, updated_at = ? WHERE id = ?').run(
            score,
            t.iso,
            n.id,
          );
          event.run(
            t.iso,
            t.ms,
            n.id,
            'score',
            JSON.stringify({ score, prev: { score: n.score }, reason }),
            null,
            r.visibility_json,
          );
          changed++;
        }
      })();
      return changed;
    },

    trimOpen(type, max, status, reason) {
      const rows = db
        .prepare<[string], NodeRow>(
          "SELECT * FROM mind_nodes WHERE type = ? AND status = 'open' ORDER BY score DESC, last_touched_at DESC, rowid",
        )
        .all(type);
      const byLabel = new Map<string, number>();
      const t = now();
      let trimmed = 0;
      db.transaction(() => {
        for (const r of rows) {
          const n = (byLabel.get(r.visibility_json) ?? 0) + 1;
          byLabel.set(r.visibility_json, n);
          if (n <= max) continue;
          db.prepare(
            'UPDATE mind_nodes SET status = ?, phase = ?, updated_at = ? WHERE id = ?',
          ).run(status, phaseOf(type, status), t.iso, r.id);
          event.run(
            t.iso,
            t.ms,
            r.id,
            'status',
            JSON.stringify({ status, prev: { status: 'open' }, reason }),
            null,
            r.visibility_json,
          );
          trimmed++;
        }
      })();
      return trimmed;
    },
  };
}
