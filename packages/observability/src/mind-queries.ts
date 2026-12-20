import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from '@yuki/memory';
import { z } from 'zod';
import type { MindEvent, MindGraph, MindNodeDetail, ThoughtItem } from './contracts.js';

/**
 * The mind graph for the owner's API: every compartment, each item with its
 * label (the API is owner-only, like run traces). A past graph is rebuilt
 * from the event log alone.
 */

type NodeRow = {
  id: string;
  type: MindGraph['nodes'][number]['type'];
  title: string;
  body: string;
  status: string;
  score: number | null;
  data_json: string;
  visibility_json: string;
  origin: string;
  person_id: string | null;
  created_at: string;
  updated_at: string;
  last_touched_at: string;
};
type EdgeRow = {
  id: string;
  from_id: string;
  to_id: string;
  kind: MindGraph['edges'][number]['kind'];
  uses: number;
  visibility_json: string;
  created_at: string;
  last_used_at: string;
};
type EventRow = {
  id: number;
  ts: string;
  node_id: string | null;
  type: string;
  data_json: string;
  run_id: string | null;
  visibility_json: string;
};
type ThoughtRow = {
  id: string;
  ts: string;
  text: string;
  mood: string | null;
  node_ids_json: string;
  run_id: string | null;
  visibility_json: string;
};

const record = z.record(z.string(), z.unknown());
const ids = z.array(z.string());

const parse = <T>(schema: z.ZodType<T>, text: string, fallback: T): T => {
  try {
    const r = schema.safeParse(JSON.parse(text));
    return r.success ? r.data : fallback;
  } catch {
    return fallback;
  }
};
const label = (text: string): Visibility =>
  parse(visibilitySchema, text, { kind: 'private', audience: [] });

const toNode = (r: NodeRow): MindGraph['nodes'][number] => ({
  id: r.id,
  type: r.type,
  title: r.title,
  body: r.body,
  status: r.status,
  score: r.score,
  data: parse(record, r.data_json, {}),
  visibility: label(r.visibility_json),
  origin: r.origin,
  personId: r.person_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastTouchedAt: r.last_touched_at,
});
const toEdge = (r: EdgeRow): MindGraph['edges'][number] => ({
  id: r.id,
  from: r.from_id,
  to: r.to_id,
  kind: r.kind,
  uses: r.uses,
  visibility: label(r.visibility_json),
  createdAt: r.created_at,
  lastUsedAt: r.last_used_at,
});
const toThought = (r: ThoughtRow): ThoughtItem => ({
  id: r.id,
  ts: r.ts,
  text: r.text,
  mood: r.mood,
  nodeIds: parse(ids, r.node_ids_json, []),
  runId: r.run_id,
  visibility: label(r.visibility_json),
});

/** One event, with the thought's text for a `thought` event. */
function toEvent(db: Db, r: EventRow): MindEvent {
  const data = parse(record, r.data_json, {});
  const thoughtId =
    r.type === 'thought' && typeof data.thought === 'string' ? data.thought : undefined;
  const t =
    thoughtId !== undefined
      ? db.prepare<[string], ThoughtRow>('SELECT * FROM thoughts WHERE id = ?').get(thoughtId)
      : undefined;
  return {
    id: r.id,
    ts: r.ts,
    nodeId: r.node_id,
    type: r.type,
    data,
    runId: r.run_id,
    visibility: label(r.visibility_json),
    ...(t ? { thought: toThought(t) } : {}),
  };
}

/** The graph now, or as it was at `to` (rebuilt from the events up to then). */
export function mindGraph(
  db: Db,
  q: { to?: string; types?: readonly string[]; nowIso: string },
): MindGraph {
  const keep = (t: string): boolean => q.types === undefined || q.types.includes(t);
  const rows = db.prepare<[], NodeRow>('SELECT * FROM mind_nodes').all();
  let nodes: MindGraph['nodes'];
  let edges: MindGraph['edges'];
  let lastEventId: number;
  if (q.to === undefined) {
    nodes = rows.map(toNode);
    edges = db.prepare<[], EdgeRow>('SELECT * FROM mind_edges').all().map(toEdge);
    lastEventId =
      db.prepare<[], { id: number | null }>('SELECT max(id) AS id FROM mind_events').get()?.id ?? 0;
  } else {
    const to = new Date(q.to).toISOString();
    const current = new Map(rows.map((r) => [r.id, toNode(r)]));
    const state = new Map<string, MindGraph['nodes'][number]>();
    const events = db
      .prepare<[string], EventRow>('SELECT * FROM mind_events WHERE ts <= ? ORDER BY id')
      .all(to);
    for (const e of events) {
      if (e.node_id === null) continue;
      const base = current.get(e.node_id);
      if (!base) continue;
      const d = parse(record, e.data_json, {});
      if (e.type === 'created') {
        state.set(e.node_id, {
          ...base,
          title: typeof d.title === 'string' ? d.title : base.title,
          status: typeof d.status === 'string' ? d.status : base.status,
          score: typeof d.score === 'number' ? d.score : null,
          visibility: label(e.visibility_json),
          updatedAt: e.ts,
          lastTouchedAt: e.ts,
        });
        continue;
      }
      const n = state.get(e.node_id);
      if (!n) continue;
      state.set(e.node_id, {
        ...n,
        ...(typeof d.title === 'string' ? { title: d.title } : {}),
        ...(typeof d.body === 'string' ? { body: d.body } : {}),
        ...(typeof d.status === 'string' ? { status: d.status } : {}),
        ...(typeof d.score === 'number'
          ? { score: d.score }
          : d.score === null
            ? { score: null }
            : {}),
        ...(d.data !== undefined ? { data: parse(record, JSON.stringify(d.data), n.data) } : {}),
        visibility: label(e.visibility_json),
        updatedAt: e.ts,
        lastTouchedAt: e.type === 'thought' ? n.lastTouchedAt : e.ts,
      });
    }
    nodes = [...state.values()];
    edges = db
      .prepare<[string], EdgeRow>('SELECT * FROM mind_edges WHERE created_at <= ?')
      .all(to)
      .map(toEdge);
    lastEventId = events.at(-1)?.id ?? 0;
  }
  nodes = nodes.filter((n) => keep(n.type));
  const present = new Set(nodes.map((n) => n.id));
  edges = edges.filter((e) => present.has(e.from) && present.has(e.to));
  const personIds = [...new Set(nodes.flatMap((n) => (n.personId !== null ? [n.personId] : [])))];
  const people = personIds.map((id) => ({
    id,
    name:
      db
        .prepare<[string], { display_name: string }>(
          'SELECT display_name FROM persons WHERE id = ?',
        )
        .get(id)?.display_name ?? id,
  }));
  return { at: q.to ?? q.nowIso, nodes, edges, people, lastEventId };
}

/** Events after an id, oldest first. */
export function mindEvents(
  db: Db,
  after: number,
  limit: number,
): { items: MindEvent[]; nextAfter: number | null } {
  const rows = db
    .prepare<[number, number], EventRow>(
      'SELECT * FROM mind_events WHERE id > ? ORDER BY id LIMIT ?',
    )
    .all(after, limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => toEvent(db, r)),
    nextAfter: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

/** One node with its history, links, thoughts and the runs that worked on it (with their cost). */
export function mindNodeDetail(db: Db, id: string): MindNodeDetail | undefined {
  const row = db.prepare<[string], NodeRow>('SELECT * FROM mind_nodes WHERE id = ?').get(id);
  if (!row) return undefined;
  const events = db
    .prepare<[string], EventRow>('SELECT * FROM mind_events WHERE node_id = ? ORDER BY id')
    .all(id)
    .map((r) => toEvent(db, r));
  const edges = db
    .prepare<[string, string], EdgeRow>('SELECT * FROM mind_edges WHERE from_id = ? OR to_id = ?')
    .all(id, id)
    .map(toEdge);
  const thoughts = db
    .prepare<[string], ThoughtRow>(
      'SELECT * FROM thoughts WHERE EXISTS (SELECT 1 FROM json_each(node_ids_json) WHERE value = ?) ORDER BY ts_ms DESC LIMIT 100',
    )
    .all(id)
    .map(toThought);
  const runIds = [...new Set(events.flatMap((e) => (e.runId !== null ? [e.runId] : [])))];
  const runs = runIds.map((runId) => {
    const r = db
      .prepare<[string], { at: string | null; cost: number | null }>(
        'SELECT min(ts) AS at, sum(cost_usd) AS cost FROM llm_calls WHERE run_id = ?',
      )
      .get(runId);
    const at = r?.at ?? events.find((e) => e.runId === runId)?.ts ?? row.created_at;
    return { runId, at, costUsd: r?.cost ?? 0 };
  });
  return { node: toNode(row), events, edges, thoughts, runs };
}

/** Thoughts before a time, newest first. */
export function mindThoughts(
  db: Db,
  before: string | undefined,
  limit: number,
): { items: ThoughtItem[]; nextBefore: string | null } {
  const ms = before === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(before);
  const rows = db
    .prepare<[number, number], ThoughtRow>(
      'SELECT * FROM thoughts WHERE ts_ms < ? ORDER BY ts_ms DESC, rowid DESC LIMIT ?',
    )
    .all(ms, limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map(toThought),
    nextBefore: rows.length > limit ? (page.at(-1)?.ts ?? null) : null,
  };
}

/** Events after an id (the live stream's batch). */
export function mindEventsAfter(db: Db, after: number, limit: number): MindEvent[] {
  return db
    .prepare<[number, number], EventRow>(
      'SELECT * FROM mind_events WHERE id > ? ORDER BY id LIMIT ?',
    )
    .all(after, limit)
    .map((r) => toEvent(db, r));
}
