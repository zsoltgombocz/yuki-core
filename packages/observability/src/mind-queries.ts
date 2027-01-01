import type { Db } from '@yuki/memory';
import { z } from 'zod';
import type {
  MindEvent,
  MindGraph,
  MindIdeas,
  MindNodeDetail,
  MindTimeline,
  ThoughtItem,
} from './contracts.js';
import { mindLoops, mindTopics, nodeLoop, nodePath } from './mind-groups.js';
import {
  label,
  parse,
  record,
  toEdge,
  toNode,
  toThought,
  type EdgeRow,
  type EventRow,
  type NodeRow,
  type ThoughtRow,
} from './mind-rows.js';

/**
 * The mind graph for the owner's API: every compartment, each item with its
 * label (the API is owner-only, like run traces). A past graph is rebuilt
 * from the event log alone.
 */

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
  return {
    at: q.to ?? q.nowIso,
    nodes,
    edges,
    loops: mindLoops(nodes),
    topics: mindTopics(nodes, edges),
    people,
    lastEventId,
  };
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
  const node = toNode(row);
  const loop = nodeLoop(db, node);
  return {
    node,
    events,
    edges,
    thoughts,
    runs,
    ...(loop !== undefined ? { loop } : {}),
    path: nodePath(db, node),
  };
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

/**
 * Major changes of her mind, newest first: events marked for the timeline
 * (a new opinion or project, an opinion that changed a lot, a project finished
 * or dropped, a video idea) and research outcomes, with what and why.
 */
export function mindTimeline(db: Db, before: string | undefined, limit: number): MindTimeline {
  const rows = db
    .prepare<[number, number], EventRow & { n_type: string | null; n_title: string | null }>(
      `SELECT e.*, n.type AS n_type, n.title AS n_title FROM mind_events e LEFT JOIN mind_nodes n ON n.id = e.node_id
       WHERE e.ts_ms < ? AND (json_extract(e.data_json, '$.timeline') IS NOT NULL OR e.type = 'research')
       ORDER BY e.ts_ms DESC, e.id DESC LIMIT ?`,
    )
    .all(before !== undefined ? Date.parse(before) : Number.MAX_SAFE_INTEGER, limit + 1);
  const page = rows.slice(0, limit);
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return {
    items: page.map((r) => {
      const data = parse(record, r.data_json, {});
      const timeline = text(data.timeline);
      const reason = text(data.reason);
      return {
        eventId: r.id,
        ts: r.ts,
        nodeId: r.node_id,
        nodeType: r.n_type,
        nodeTitle: r.n_title,
        kind: r.type,
        what:
          timeline ??
          (r.type === 'research'
            ? `research: ${reason ?? 'done'}${r.n_title !== null ? ` · ${r.n_title}` : ''}`
            : r.type),
        why: timeline !== null ? reason : null,
        runId: r.run_id,
        visibility: label(r.visibility_json),
      };
    }),
    nextBefore: rows.length > limit ? (page.at(-1)?.ts ?? null) : null,
  };
}

const ideaStatus = z.enum(['proposed', 'accepted', 'deferred', 'declined']);

/** Her video ideas (projects proposed to the owner), open ones first, then newest. */
export function mindIdeas(db: Db): MindIdeas {
  const rows = db
    .prepare<[], NodeRow>(
      "SELECT * FROM mind_nodes WHERE type = 'project' AND json_extract(data_json, '$.video') IS NOT NULL",
    )
    .all();
  const order = { proposed: 0, deferred: 1, accepted: 2, declined: 3 } as const;
  const items = rows.flatMap((r) => {
    const data = parse(record, r.data_json, {});
    const v = data.video;
    if (typeof v !== 'object' || v === null) return [];
    const video = v as Record<string, unknown>;
    const status = ideaStatus.safeParse(video.status);
    if (!status.success) return [];
    return [
      {
        nodeId: r.id,
        title: r.title,
        goal: typeof data.goal === 'string' ? data.goal : r.body,
        pitch: typeof video.pitch === 'string' ? video.pitch : '',
        status: status.data,
        proposedAt: typeof video.proposedAt === 'string' ? video.proposedAt : r.updated_at,
        decidedAt: typeof video.decidedAt === 'string' ? video.decidedAt : null,
        projectStatus: r.status,
        notes: Array.isArray(data.notes) ? data.notes.length : 0,
        visibility: label(r.visibility_json),
      },
    ];
  });
  items.sort(
    (a, b) => order[a.status] - order[b.status] || b.proposedAt.localeCompare(a.proposedAt),
  );
  return { items };
}
