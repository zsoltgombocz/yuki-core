import { startOfLocalDay } from '@yuki/kernel';
import { canSee, cosine, type Audience, type Db, type MindNodeType } from '@yuki/memory';
import type { MindMap } from './mind2-contracts.js';
import { cut, mindLoops, questionOf, topicAssignments } from './mind-groups.js';
import { allowedMoves, hasColumn, hasTable, readMindNodes } from './mind2-queries.js';
import { label } from './mind-rows.js';

/*
 * Her mind as the owner's Mind page draws it. Topics are islands (the line of questions that grew
 * from one root question); findings no question links to join the nearest topic by similarity,
 * or stay loose (a wrong topic is worse than none); what she knows about the owner is kept apart;
 * a question asked again and again is one node. Read-only, computed from what is stored, no
 * model calls.
 */

/** A topic needs this many nodes to be an island. */
export const ISLAND_MIN_NODES = 3;
/** At most this many islands; the quietest topics are reachable through search only. */
export const MAX_ISLANDS = 14;
/** A finding joins a topic only this similar to the topic's centre (cosine). */
export const FINDING_TOPIC_MIN = 0.6;
/** …and only this much more similar than to the next-best topic. */
export const FINDING_TOPIC_MARGIN = 0.03;
/** A question asked this often is one node with "↻ N" (fewer rewordings stay separate). */
export const LOOP_MIN_SHOWN = 5;
/** A question asked this often is stuck. */
export const STUCK_LOOP_COUNT = 10;
/** A promise without a move for this long is stuck. */
export const STUCK_PROMISE_MS = 3 * 86_400_000;
/** "Now" on an island: she touched it within this long. */
export const NOW_MS = 3_600_000;
/** Longest label on the map. */
export const MAP_LABEL_CHARS = 32;
/** Most findings in "Found out". */
const FOUND_OUT_MAX = 50;
/** Nodes read at most. */
const READ_LIMIT = 8000;

type Kind = MindMap['nodes'][number]['kind'];
type Item = ReturnType<typeof readMindNodes>[number];

const KIND_OF: Partial<Record<MindNodeType, Kind>> = {
  curiosity: 'question',
  fact: 'finding',
  spark: 'finding',
  result: 'finding',
  note: 'finding',
  project: 'doing',
  habit: 'doing',
  commitment: 'promise',
  deliverable: 'promise',
  opinion: 'opinion',
  impression: 'opinion',
};

/** Statuses that mean it is over, whatever the type. */
const DONE = new Set([
  'answered',
  'dropped',
  'closed',
  'done',
  'delivered',
  'acknowledged',
  'expired',
  'merged',
  'fulfilled',
  'superseded',
  'resolved',
  'wontfix',
  'no_audience',
  'retired',
  'deleted',
  'parked',
  'archived',
]);

/** Fixed openings that say nothing on a label. */
const OPENINGS: readonly RegExp[] = [
  /^what i read contradicted what i thought:\s*(now\s*)?/i,
  /^who (they are|he is|she is) to me:\s*/i,
  /^note not saved:\s*/i,
  /^(finding|result|note|fact|spark|idea|question|answer|update):\s*/i,
  /^(i learned|i found out|i read|i noticed) that\s+/i,
];

/**
 * A map label: at most 32 characters, cut at a word end, without fixed openings or wrapping
 * quotes. Never reads the body.
 */
export function shortLabel(text: string): string {
  let t = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) {
    const before = t;
    for (const re of OPENINGS) t = t.replace(re, '');
    t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
    if (t === before) break;
  }
  if (t === '') t = text.trim();
  t = t.charAt(0).toUpperCase() + t.slice(1);
  return cut(t, MAP_LABEL_CHARS);
}

const isOpen = (n: Item): boolean => {
  if (n.phase === 'closed' || n.phase === 'done') return false;
  return !DONE.has(n.status);
};

const fromBlob = (b: Buffer): Float32Array =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** The inputs of {@link mindMap}. */
export type MindMapInput = {
  nowMs: number;
  timezone: string;
  ownerId: string | undefined;
  audience: Audience | undefined;
  /** What the running mind step is about, when known. */
  nowNodeId: string | null;
};

/** Build the Mind page's map. */
export function mindMap(db: Db, q: MindMapInput): MindMap {
  const all = readMindNodes(db, q.audience ? { audience: q.audience } : {}, READ_LIMIT);
  // On the map: questions, findings, doings (not her built-in habits), promises, opinions.
  const shown = all.filter((n) => {
    const kind = KIND_OF[n.type];
    if (kind === undefined) return false;
    if (n.type === 'habit' && n.data.builtin !== undefined) return false;
    return true;
  });
  const byId = new Map(shown.map((n) => [n.id, n]));
  const kindOf = (n: Item): Kind => KIND_OF[n.type] ?? 'finding';
  const present = new Set(byId.keys());
  const edges = hasTable(db, 'mind_edges')
    ? db
        .prepare<[], { from_id: string; to_id: string; kind: MindMap['edges'][number]['kind'] }>(
          'SELECT from_id, to_id, kind FROM mind_edges',
        )
        .all()
        .filter((e) => present.has(e.from_id) && present.has(e.to_id))
        .map((e) => ({ from: e.from_id, to: e.to_id, kind: e.kind }))
    : [];

  // What she knows about the owner: apart, never among her findings.
  const aboutOwner = (n: Item): boolean =>
    q.ownerId !== undefined &&
    (kindOf(n) === 'finding' || kindOf(n) === 'opinion') &&
    n.people.some((p) => p.personId === q.ownerId && p.role === 'about');
  const aboutYou = new Set(shown.filter(aboutOwner).map((n) => n.id));

  // A question asked again and again stands for all of them.
  const loops = mindLoops(shown).filter((l) => l.count >= LOOP_MIN_SHOWN);
  const repOf = new Map<string, string>();
  const loopOf = new Map<string, (typeof loops)[number]>();
  for (const l of loops) {
    loopOf.set(l.representativeId, l);
    for (const m of l.memberIds) repOf.set(m, l.representativeId);
  }
  const rep = (id: string): string => repOf.get(id) ?? id;

  // Topics from the links; then findings nobody links to, by similarity.
  const topicOf = new Map<string, string>();
  for (const [id, topic] of topicAssignments(
    shown.filter((n) => !aboutYou.has(n.id)),
    edges,
  ))
    if (byId.has(id) && !aboutYou.has(id)) topicOf.set(id, topic);
  const computed = new Set<string>();
  const vectors = readVectors(db);
  if (vectors.size > 0) {
    const sums = new Map<string, { v: Float32Array; n: number }>();
    for (const [id, topic] of topicOf) {
      const v = vectors.get(id);
      if (!v) continue;
      const s = sums.get(topic) ?? { v: new Float32Array(v.length), n: 0 };
      if (s.v.length !== v.length) continue;
      for (let i = 0; i < v.length; i++) s.v[i] = (s.v[i] ?? 0) + (v[i] ?? 0);
      s.n++;
      sums.set(topic, s);
    }
    const centres = [...sums.entries()].map(([topic, s]) => ({ topic, v: s.v }));
    for (const n of shown) {
      if (kindOf(n) !== 'finding' || topicOf.has(n.id) || aboutYou.has(n.id)) continue;
      const v = vectors.get(n.id);
      if (!v) continue;
      let best: { topic: string; sim: number } | undefined;
      let second = -1;
      for (const c of centres) {
        if (c.v.length !== v.length) continue;
        const sim = cosine(v, c.v);
        if (best === undefined || sim > best.sim) {
          if (best !== undefined) second = best.sim;
          best = { topic: c.topic, sim };
        } else if (sim > second) second = sim;
      }
      if (best && best.sim >= FINDING_TOPIC_MIN && best.sim - second >= FINDING_TOPIC_MARGIN) {
        topicOf.set(n.id, best.topic);
        computed.add(n.id);
      }
    }
  }

  // Islands: topics of 3 nodes or more (loop members counted once), the busiest first.
  const members = new Map<string, Set<string>>();
  for (const [id, topic] of topicOf) {
    const set = members.get(topic) ?? new Set<string>();
    set.add(rep(id));
    members.set(topic, set);
  }
  const weekAgo = q.nowMs - 7 * 86_400_000;
  const busy = (ids: Set<string>): number =>
    [...ids].filter((id) => {
      const n = byId.get(id);
      return n !== undefined && Date.parse(n.updatedAt) >= weekAgo;
    }).length;
  const islandIds = [...members.entries()]
    .filter(([, ids]) => ids.size >= ISLAND_MIN_NODES)
    .sort((a, b) => busy(b[1]) - busy(a[1]) || b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, MAX_ISLANDS)
    .map(([id]) => id);
  const islandSet = new Set(islandIds);
  const islandOf = (id: string): string | null => {
    const t = topicOf.get(id);
    if (t !== undefined && islandSet.has(t)) return t;
    // A loop's representative lives where any of its rewordings does.
    const loop = loopOf.get(id);
    if (loop)
      for (const m of loop.memberIds) {
        const mt = topicOf.get(m);
        if (mt !== undefined && islandSet.has(mt)) return mt;
      }
    return null;
  };

  // What is stuck: open promises with no move for days (or overdue, or given up), and
  // questions asked 10 times or more.
  const stuck: MindMap['stuck'] = [];
  for (const n of shown) {
    if (n.type !== 'commitment' || !isOpen(n)) continue;
    const due = n.dueAt !== null ? Date.parse(n.dueAt) : NaN;
    const overdue = !Number.isNaN(due) && due < q.nowMs;
    const quiet = q.nowMs - Date.parse(n.updatedAt) > STUCK_PROMISE_MS;
    const gaveUp = typeof n.data.gaveUpAt === 'string';
    if (!overdue && !quiet && !gaveUp) continue;
    stuck.push({
      nodeId: n.id,
      kind: 'promise',
      label: shortLabel(n.title),
      reason: gaveUp
        ? 'background work gave up'
        : overdue
          ? 'overdue'
          : `no progress for ${String(Math.floor((q.nowMs - Date.parse(n.updatedAt)) / 86_400_000))} days`,
      moves: allowedMoves(n.type, n.status),
    });
  }
  for (const l of loops) {
    const r = byId.get(l.representativeId);
    if (!r || l.count < STUCK_LOOP_COUNT) continue;
    if (
      !l.memberIds.some((m) => {
        const n = byId.get(m);
        return n !== undefined && isOpen(n);
      })
    )
      continue;
    stuck.push({
      nodeId: r.id,
      kind: 'loop',
      label: shortLabel(questionOf(r)),
      reason: `asked ${String(l.count)} times`,
      moves: allowedMoves(r.type, r.status),
    });
  }
  const stuckIds = new Set(stuck.map((s) => s.nodeId));

  // Which nodes are drawn: those of the islands, about the owner, loose findings, and stuck ones.
  const shortLabels = readShortLabels(db);
  const labelOf = (n: Item): string => {
    const stored = shortLabels.get(n.id);
    if (stored !== undefined) return cut(stored, MAP_LABEL_CHARS);
    return shortLabel(n.type === 'curiosity' ? questionOf(n) : n.title);
  };
  const dayStart = startOfLocalDay(new Date(q.nowMs), q.timezone).getTime();
  const looseIds: string[] = [];
  const drawn = new Map<string, MindMap['nodes'][number]>();
  const draw = (n: Item, islandId: string | null): void => {
    if (drawn.has(n.id)) return;
    const loop = loopOf.get(n.id);
    drawn.set(n.id, {
      id: n.id,
      type: n.type,
      kind: kindOf(n),
      label: labelOf(n),
      status: n.status,
      open: isOpen(n),
      today: Date.parse(n.updatedAt) >= dayStart,
      at: n.updatedAt,
      islandId,
      computedTopic: islandId !== null && computed.has(n.id),
      loop: loop ? { id: loop.id, count: loop.count, memberIds: loop.memberIds } : null,
      private: n.visibility.kind !== 'public',
    });
  };
  for (const n of shown) {
    if (repOf.has(n.id) && repOf.get(n.id) !== n.id) continue;
    if (aboutYou.has(n.id)) {
      draw(n, null);
      continue;
    }
    const island = islandOf(n.id);
    if (island !== null) draw(n, island);
    else if (kindOf(n) === 'finding') {
      draw(n, null);
      looseIds.push(n.id);
    } else if (stuckIds.has(n.id)) draw(n, null);
  }
  const nodes = [...drawn.values()];

  // Links inside one island, loop members folded into their representative.
  const seen = new Set<string>();
  const islandEdges: MindMap['edges'] = [];
  for (const e of edges) {
    const from = rep(e.from);
    const to = rep(e.to);
    if (from === to) continue;
    const a = drawn.get(from);
    const b = drawn.get(to);
    if (!a || !b || a.islandId === null || a.islandId !== b.islandId) continue;
    const key = `${from}>${to}>${e.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    islandEdges.push({ from, to, kind: e.kind });
  }

  // Arrows between islands: a question in one grew out of the other.
  const fromOf = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.kind !== 'spawned_from') continue;
    const a = drawn.get(rep(e.from));
    const b = drawn.get(rep(e.to));
    if (!a || !b || a.islandId === null || b.islandId === null || a.islandId === b.islandId)
      continue;
    const set = fromOf.get(a.islandId) ?? new Set<string>();
    set.add(b.islandId);
    fromOf.set(a.islandId, set);
  }

  const nowNode = q.nowNodeId !== null ? rep(q.nowNodeId) : null;
  const islands: MindMap['islands'] = islandIds.map((id) => {
    const ids = nodes.filter((n) => n.islandId === id).map((n) => n.id);
    const root = byId.get(id);
    return {
      id,
      label: shortLabel(root ? questionOf(root) : 'Earlier question'),
      nodeIds: ids,
      from: [...(fromOf.get(id) ?? [])],
      flags: {
        now:
          (nowNode !== null && ids.includes(nowNode)) ||
          ids.some((i) => {
            const n = byId.get(i);
            return n !== undefined && q.nowMs - Date.parse(n.updatedAt) <= NOW_MS;
          }),
        rewordings: Math.max(0, ...ids.map((i) => loopOf.get(i)?.count ?? 0)),
        stuck: ids.some((i) => stuckIds.has(i)),
        private: ids.some((i) => drawn.get(i)?.private === true),
      },
    };
  });

  // Found out: findings of today and yesterday, never about the owner, with her words.
  const yesterday = startOfLocalDay(new Date(dayStart - 12 * 3_600_000), q.timezone).getTime();
  const recent = shown
    .filter(
      (n) => kindOf(n) === 'finding' && !aboutYou.has(n.id) && Date.parse(n.createdAt) >= yesterday,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
    .slice(0, FOUND_OUT_MAX);
  const saidOf = thoughtsAbout(
    db,
    recent.map((n) => n.id),
    yesterday,
    q.audience,
  );
  const questionFor = new Map<string, string>();
  for (const e of edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) continue;
    if (kindOf(a) === 'finding' && b.type === 'curiosity' && !questionFor.has(a.id))
      questionFor.set(a.id, rep(b.id));
    if (kindOf(b) === 'finding' && a.type === 'curiosity' && !questionFor.has(b.id))
      questionFor.set(b.id, rep(a.id));
  }
  const foundOut: MindMap['foundOut'] = recent.map((n) => ({
    nodeId: n.id,
    label: labelOf(n),
    said: saidOf.get(n.id) ?? null,
    fromNodeId: questionFor.get(n.id) ?? null,
    at: n.createdAt,
  }));

  return {
    islands,
    aboutYou: { nodeIds: nodes.filter((n) => aboutYou.has(n.id)).map((n) => n.id) },
    loose: { nodeIds: looseIds },
    nodes,
    edges: islandEdges,
    foundOut,
    stuck,
    nowNodeId: nowNode !== null && drawn.has(nowNode) ? nowNode : null,
  };
}

/** The node vectors of the model most nodes have one for (empty without any). */
function readVectors(db: Db): Map<string, Float32Array> {
  if (!hasTable(db, 'mind_node_vectors')) return new Map();
  const model = db
    .prepare<[], { model: string }>(
      'SELECT model FROM mind_node_vectors GROUP BY model ORDER BY count(*) DESC LIMIT 1',
    )
    .get()?.model;
  if (model === undefined) return new Map();
  const out = new Map<string, Float32Array>();
  for (const r of db
    .prepare<[string], { node_id: string; vector: Buffer }>(
      'SELECT node_id, vector FROM mind_node_vectors WHERE model = ?',
    )
    .all(model))
    out.set(r.node_id, fromBlob(r.vector));
  return out;
}

/** Short labels written for nodes (none until a fill writes them). */
function readShortLabels(db: Db): Map<string, string> {
  if (!hasColumn(db, 'mind_nodes', 'short_label')) return new Map();
  return new Map(
    db
      .prepare<[], { id: string; short_label: string }>(
        "SELECT id, short_label FROM mind_nodes WHERE short_label IS NOT NULL AND trim(short_label) != ''",
      )
      .all()
      .map((r) => [r.id, r.short_label.trim()]),
  );
}

/** Her newest thought about each node since a time, as the audience may see it. */
function thoughtsAbout(
  db: Db,
  ids: readonly string[],
  sinceMs: number,
  audience: Audience | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  if (ids.length === 0 || !hasTable(db, 'thoughts')) return out;
  const want = new Set(ids);
  const rows = db
    .prepare<[number], { text: string; node_ids_json: string; visibility_json: string }>(
      'SELECT text, node_ids_json, visibility_json FROM thoughts WHERE ts_ms >= ? ORDER BY ts_ms DESC LIMIT 2000',
    )
    .all(sinceMs);
  for (const r of rows) {
    if (audience !== undefined && !visibleJson(r.visibility_json, audience)) continue;
    let nodeIds: unknown;
    try {
      nodeIds = JSON.parse(r.node_ids_json);
    } catch {
      continue;
    }
    if (!Array.isArray(nodeIds)) continue;
    for (const id of nodeIds)
      if (typeof id === 'string' && want.has(id) && !out.has(id)) out.set(id, r.text);
  }
  return out;
}

const visibleJson = (json: string, audience: Audience): boolean => canSee(label(json), audience);
