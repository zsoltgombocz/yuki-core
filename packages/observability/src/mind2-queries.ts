import { z } from 'zod';
import type { LaneNamer } from '@yuki/context';
import type { Visibility } from '@yuki/events';
import {
  MIND_LIFECYCLES,
  MIND_NODE_TYPES,
  PUBLIC,
  canSee,
  privateTo,
  visibilitySql,
  type Audience,
  type Db,
  type MindNodeType,
} from '@yuki/memory';
import type { TraceStore } from '@yuki/memory';
import type {
  Attention,
  AttentionItem,
  CapabilityItem,
  ConversationItem,
  Fronts,
  GapItem,
  HealthActivity,
  MindCapabilities,
  MindNodeItem,
  MindStep,
  MindStimuli,
  PersonNowView,
  StateBlockRecord,
} from './mind2-contracts.js';
import type { MindApiProviders, MindNodeLike } from './mind2-providers.js';
import { label, parse, record } from './mind-rows.js';
import { redactForgottenStates } from './forgotten-states.js';

/** The audience of an `audience` query value; undefined: the owner (everything). */
export function audienceOf(value: string | undefined): Audience | undefined {
  if (value === undefined) return undefined;
  return value === 'public' ? PUBLIC : privateTo(value);
}

/**
 * The PersonId behind an audience id without a colon: a person stored under that id, or the
 * person of a talk session with that id (a session talks as its person, so it sees what a
 * DM with them may show). Undefined when neither exists.
 */
export function personOfAudienceId(db: Db, id: string): string | undefined {
  const person = db
    .prepare<[string], { id: string }>('SELECT id FROM persons WHERE id = ?')
    .get(id);
  if (person) return person.id;
  if (!hasTable(db, 'talk_sessions')) return undefined;
  return db
    .prepare<[string], { person_id: string }>('SELECT person_id FROM talk_sessions WHERE id = ?')
    .get(id)?.person_id;
}

/** Whether an audience (or the owner, `undefined`) may see an item. */
export const visibleTo = (v: Visibility, audience: Audience | undefined): boolean =>
  audience === undefined || canSee(v, audience);

/** A lane as a readable name: "discord #general", "discord DM with Morgan". */
export const laneTitle = (laneName: LaneNamer, lane: string): string => {
  const n = laneName(lane);
  return n.platform === 'internal' ? n.name : `${n.platform} ${n.name}`;
};

// ── schema probes: the mind store gains columns and tables over time ──

const probes = new WeakMap<Db, Map<string, boolean>>();
const probe = (db: Db, key: string, check: () => boolean): boolean => {
  let m = probes.get(db);
  if (!m) {
    m = new Map<string, boolean>();
    probes.set(db, m);
  }
  const hit = m.get(key);
  if (hit !== undefined) return hit;
  const v = check();
  m.set(key, v);
  return v;
};

/** Whether a table exists. */
export const hasTable = (db: Db, table: string): boolean =>
  probe(
    db,
    `t:${table}`,
    () =>
      db
        .prepare<[string], { n: number }>(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table)?.n === 1,
  );

/** Whether a table has a column. */
export const hasColumn = (db: Db, table: string, column: string): boolean =>
  probe(db, `c:${table}.${column}`, () =>
    (db.pragma(`table_info(${table})`) as { name: string }[]).some((c) => c.name === column),
  );

// ── nodes ──

type NodeRow = {
  id: string;
  type: string;
  title: string;
  body: string;
  status: string;
  score: number | null;
  data_json: string;
  visibility_json: string;
  person_id: string | null;
  created_at: string;
  updated_at: string;
  phase?: string | null;
  activation?: number | null;
  due_at?: string | null;
  ends_at?: string | null;
  delivered_at?: string | null;
  ground_id?: string | null;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number => {
  const n = num(v);
  return n === null ? 0 : Math.max(0, Math.round(n));
};

/** The people of nodes, from `mind_node_people` when the store has it. */
function peopleOf(
  db: Db,
  ids: readonly string[],
): Map<string, { personId: string; role: string }[]> {
  const out = new Map<string, { personId: string; role: string }[]>();
  if (ids.length === 0 || !hasTable(db, 'mind_node_people')) return out;
  const rows = db
    .prepare<[string], { node_id: string; person_id: string; role: string }>(
      'SELECT node_id, person_id, role FROM mind_node_people WHERE node_id IN (SELECT value FROM json_each(?)) ORDER BY person_id, role',
    )
    .all(JSON.stringify(ids));
  for (const r of rows) {
    const list = out.get(r.node_id) ?? [];
    list.push({ personId: r.person_id, role: r.role });
    out.set(r.node_id, list);
  }
  return out;
}

/**
 * A node type as the contract lists it. The store refuses any other type on write, so
 * this only guards a row written by hand: it is shown as a note rather than failing the page.
 */
export function nodeTypeOf(t: string): MindNodeType {
  return (MIND_NODE_TYPES as readonly string[]).includes(t) ? (t as MindNodeType) : 'note';
}

/** A row of `mind_nodes` as a monitor item; new columns read when present, else from the payload. */
export function nodeItemOf(
  r: NodeRow,
  people: { personId: string; role: string }[] | undefined,
): MindNodeItem & { body: string; data: Record<string, unknown> } {
  const data = parse(record, r.data_json, {});
  return {
    id: r.id,
    type: nodeTypeOf(r.type),
    title: r.title,
    status: r.status,
    phase: r.phase ?? str(data.phase),
    score: r.score,
    activation: r.activation ?? num(data.activation),
    dueAt: r.due_at ?? str(data.dueAt),
    endsAt: r.ends_at ?? str(data.endsAt),
    deliveredAt: r.delivered_at ?? str(data.deliveredAt),
    groundId: r.ground_id ?? str(data.groundId),
    people: people ?? (r.person_id !== null ? [{ personId: r.person_id, role: 'about' }] : []),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    visibility: label(r.visibility_json),
    body: r.body,
    data,
  };
}

/** A node of the mind store's own type as a monitor item. */
export function nodeItemFromLike(n: MindNodeLike): MindNodeItem {
  return {
    id: n.id,
    type: nodeTypeOf(n.type),
    title: n.title,
    status: n.status,
    phase: n.phase ?? null,
    score: n.score ?? null,
    activation: n.activation ?? null,
    dueAt: n.dueAt ?? null,
    endsAt: n.endsAt ?? null,
    deliveredAt: n.deliveredAt ?? null,
    groundId: n.groundId ?? null,
    people: n.people
      ? n.people.map((p) => ({ personId: p.personId, role: p.role }))
      : n.personId !== undefined && n.personId !== null
        ? [{ personId: n.personId, role: 'about' }]
        : [],
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    visibility: n.visibility,
  };
}

/** Filter of {@link listMindNodes}. */
export type MindNodeFilter = {
  types?: readonly string[];
  phase?: string;
  status?: string;
  person?: string;
  audience?: Audience;
};

/** Read nodes with the new columns when the store has them, every item with its people. */
export function readMindNodes(
  db: Db,
  f: MindNodeFilter,
  limit: number,
  offset = 0,
): (MindNodeItem & { body: string; data: Record<string, unknown> })[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (f.types && f.types.length > 0) {
    where.push('type IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(f.types));
  }
  if (f.status !== undefined) {
    where.push('status = ?');
    params.push(f.status);
  }
  if (f.phase !== undefined) {
    if (hasColumn(db, 'mind_nodes', 'phase')) where.push('phase = ?');
    else where.push("json_extract(data_json, '$.phase') = ?");
    params.push(f.phase);
  }
  if (f.person !== undefined) {
    const linked = hasTable(db, 'mind_node_people')
      ? ' OR id IN (SELECT node_id FROM mind_node_people WHERE person_id = ?)'
      : '';
    where.push(`(person_id = ?${linked})`);
    params.push(f.person);
    if (linked !== '') params.push(f.person);
  }
  if (f.audience) {
    const v = visibilitySql('visibility_json', f.audience);
    where.push(v.sql);
    params.push(...v.params);
  }
  const rows = db
    .prepare<(string | number)[], NodeRow>(
      `SELECT * FROM mind_nodes ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY updated_at DESC, id LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  const people = peopleOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => nodeItemOf(r, people.get(r.id)));
}

/** The statuses a node may move to now, from its type's move table (none without one). */
export const allowedMoves = (type: MindNodeType, status: string): string[] => [
  ...(MIND_LIFECYCLES[type]?.moves[status] ?? []),
];

/** Strip the payload of a node read for a list (the monitor list shows no bodies). */
export const listItem = (
  n: MindNodeItem & { body?: string; data?: Record<string, unknown> },
): MindNodeItem => {
  const { body: _body, data: _data, ...rest } = n;
  return rest;
};

// ── node references ──

/** A node's type and title as an audience may see them; both null when hidden or gone. */
export type NodeRefInfo = { type: MindNodeType | null; title: string | null };

const HIDDEN: NodeRefInfo = { type: null, title: null };

/**
 * The type and title of nodes by id, whatever their status (closed and archived nodes too),
 * each checked against the audience: a node it may not see, or one no longer stored, gets
 * nulls, so a title never leaves through a reference.
 */
export function nodeRefs(
  db: Db,
  ids: Iterable<string>,
  audience: Audience | undefined,
): (id: string) => NodeRefInfo {
  const wanted = [...new Set(ids)];
  const found = new Map<string, NodeRefInfo>();
  if (wanted.length > 0 && hasTable(db, 'mind_nodes')) {
    const rows = db
      .prepare<[string], { id: string; type: string; title: string; visibility_json: string }>(
        'SELECT id, type, title, visibility_json FROM mind_nodes WHERE id IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(wanted));
    for (const r of rows)
      if (visibleTo(label(r.visibility_json), audience))
        found.set(r.id, { type: nodeTypeOf(r.type), title: r.title });
  }
  return (id) => found.get(id) ?? HIDDEN;
}

/** The node ids an action of a step names (`nodeId`, `askId`, `nodeIds`). */
export function actionNodeIds(action: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['nodeId', 'askId']) if (typeof action[k] === 'string') out.push(action[k]);
  if (Array.isArray(action.nodeIds))
    for (const x of action.nodeIds) if (typeof x === 'string') out.push(x);
  return [...new Set(out)];
}

/** Steps with the type and title next to every node id they carry, through the audience. */
export function withStepRefs(
  db: Db,
  steps: readonly MindStep[],
  audience: Audience | undefined,
): MindStep[] {
  const ids: string[] = [];
  for (const st of steps) {
    if (st.stimulus.nodeId !== null) ids.push(st.stimulus.nodeId);
    for (const w of [...(st.workingSet?.items ?? []), ...(st.workingSet?.leftOut ?? [])])
      ids.push(w.id);
    for (const a of st.actions) ids.push(...actionNodeIds(a.action));
  }
  const ref = nodeRefs(db, ids, audience);
  return steps.map((st) => ({
    ...st,
    stimulus: {
      ...st.stimulus,
      ...(st.stimulus.nodeId !== null
        ? {
            nodeType: ref(st.stimulus.nodeId).type,
            nodeTitle: ref(st.stimulus.nodeId).title,
          }
        : {}),
    },
    workingSet: st.workingSet && {
      items: st.workingSet.items.map((w) => ({ ...w, ...ref(w.id) })),
      leftOut: st.workingSet.leftOut.map((w) => ({ ...w, ...ref(w.id) })),
    },
    actions: st.actions.map((a) => ({
      ...a,
      nodes: actionNodeIds(a.action).map((id) => ({ id, ...ref(id) })),
    })),
  }));
}

// ── capabilities ──

const stringList = z.array(z.string());

/**
 * Of the given nodes, those that block an open node the audience may see (an active or waiting
 * node linked to them `blocked_by`).
 */
function blockingOpenNodes(
  db: Db,
  ids: readonly string[],
  audience: Audience | undefined,
): Set<string> {
  const out = new Set<string>();
  if (ids.length === 0 || !hasTable(db, 'mind_edges') || !hasColumn(db, 'mind_nodes', 'phase'))
    return out;
  const v = audience ? visibilitySql('b.visibility_json', audience) : undefined;
  const rows = db
    .prepare<string[], { id: string }>(
      `SELECT DISTINCT e.to_id AS id FROM mind_edges e JOIN mind_nodes b ON b.id = e.from_id
       WHERE e.kind = 'blocked_by' AND e.to_id IN (SELECT value FROM json_each(?))
         AND b.phase IN ('active', 'waiting')${v ? ` AND ${v.sql}` : ''}`,
    )
    .all(JSON.stringify(ids), ...(v?.params ?? []));
  for (const r of rows) out.add(r.id);
  return out;
}

/** Of the given nodes, those whose last status change was the owner's decision. */
function ownerDecided(db: Db, ids: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (ids.length === 0 || !hasTable(db, 'mind_events')) return out;
  const rows = db
    .prepare<[string], { node_id: string; actor: unknown }>(
      `SELECT node_id, json_extract(data_json, '$.actor') AS actor FROM mind_events e
       WHERE node_id IN (SELECT value FROM json_each(?)) AND type = 'status'
         AND id = (SELECT max(id) FROM mind_events WHERE node_id = e.node_id AND type = 'status')`,
    )
    .all(JSON.stringify(ids));
  for (const r of rows) if (r.actor === 'owner') out.add(r.node_id);
  return out;
}

/**
 * Whether a capability or gap waits for the owner: a capability she asked for or lacks, a
 * gap she raised, or either one blocking an open node; not once the owner has decided it and
 * nothing has moved since.
 */
function needsDecisionOf(
  n: { id: string; type: string; status: string },
  blocking: Set<string>,
  decided: Set<string>,
): boolean {
  if (decided.has(n.id)) return false;
  if (n.type === 'capability')
    return n.status === 'requested' || n.status === 'missing' || blocking.has(n.id);
  if (n.status === 'resolved' || n.status === 'wontfix') return false;
  return n.status === 'raised' || blocking.has(n.id);
}

/** Her capabilities and gaps from their mind nodes. */
export function readCapabilities(db: Db, audience: Audience | undefined): MindCapabilities {
  const nodes = readMindNodes(
    db,
    { types: ['capability', 'gap'], ...(audience ? { audience } : {}) },
    1000,
  );
  const ids = nodes.map((n) => n.id);
  const blocking = blockingOpenNodes(db, ids, audience);
  const decided = ownerDecided(db, ids);
  const items: CapabilityItem[] = [];
  const gaps: GapItem[] = [];
  for (const n of nodes) {
    const d = n.data;
    const needsDecision = needsDecisionOf(n, blocking, decided);
    if (n.type === 'capability') {
      items.push({
        id: n.id,
        name: str(d.name) ?? n.title,
        status: n.status,
        purpose: str(d.purpose) ?? (n.body !== '' ? n.body : null),
        introduction: str(d.introduction),
        tools: stringList.safeParse(d.tools).data ?? [],
        version: str(d.version),
        okCount: int(d.okCount ?? d.ok),
        failCount: int(d.failCount ?? d.fail),
        lastError: str(d.lastError),
        lastUsedAt: str(d.lastUsedAt),
        needsDecision,
        visibility: n.visibility,
      });
    } else {
      gaps.push({
        id: n.id,
        capability: str(d.capability) ?? n.title,
        detail: str(d.detail) ?? n.body,
        status: n.status,
        count: Math.max(1, int(d.count)),
        firstAt: n.createdAt,
        lastAt: n.updatedAt,
        needsDecision,
        visibility: n.visibility,
      });
    }
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1));
  return { items, gaps };
}

// ── person now ──

const COMMITMENT_DONE = new Set([
  'delivered',
  'closed',
  'dropped',
  'merged',
  'acknowledged',
  'expired',
]);

/** What is live between her and one person: from the mind store, or from the nodes table. */
export function readPersonNow(
  db: Db,
  providers: MindApiProviders,
  personId: string,
  audience: Audience | undefined,
  nowMs: number,
): PersonNowView | undefined {
  const person = db
    .prepare<[string], { display_name: string }>('SELECT display_name FROM persons WHERE id = ?')
    .get(personId);
  if (!person) return undefined;
  const lastContactAt =
    db
      .prepare<[string], { ts: string | null }>(
        "SELECT max(ts) AS ts FROM messages WHERE person_id = ? AND role = 'user'",
      )
      .get(personId)?.ts ?? null;
  const keep = (n: MindNodeItem): boolean => visibleTo(n.visibility, audience);
  if (providers.mind) {
    // The store filters by audience itself; the owner reads it as the person's own DM sees it
    // and every other compartment through the nodes table below is not needed.
    const now = providers.mind.personNow(personId, audience ?? privateTo(personId), nowMs);
    const map = (xs: readonly MindNodeLike[]): MindNodeItem[] =>
      xs.map(nodeItemFromLike).filter(keep);
    const impression = now.impression ? nodeItemFromLike(now.impression) : null;
    return {
      personId,
      name: person.display_name,
      commitments: map(now.commitments),
      deliverables: map(now.deliverables),
      situations: map(now.situations),
      asks: map(now.asks),
      facts: map(now.facts),
      impression: impression && keep(impression) ? impression : null,
      lastContactAt,
    };
  }
  const nodes = readMindNodes(
    db,
    {
      types: ['commitment', 'deliverable', 'situation', 'ask', 'fact', 'impression'],
      person: personId,
      ...(audience ? { audience } : {}),
    },
    500,
  );
  const live = (n: MindNodeItem): boolean =>
    n.phase !== 'closed' && n.phase !== 'done' && !COMMITMENT_DONE.has(n.status);
  const of = (type: string): MindNodeItem[] =>
    nodes.filter((n) => n.type === type && live(n)).map(listItem);
  const impression = nodes.find((n) => n.type === 'impression');
  return {
    personId,
    name: person.display_name,
    commitments: of('commitment'),
    deliverables: of('deliverable'),
    situations: of('situation'),
    asks: of('ask'),
    facts: nodes.filter((n) => n.type === 'fact').map(listItem),
    impression: impression ? listItem(impression) : null,
    lastContactAt,
  };
}

// ── stimuli and fronts ──

/** The loop's queue as the monitor shows it; empty when the loop is not here. */
export function readStimuli(
  providers: MindApiProviders,
  audience: Audience | undefined,
): MindStimuli {
  const q = providers.stimuli;
  if (!q) return { available: false, pending: [], running: null, nextWake: null };
  return {
    available: true,
    pending: q
      .pending()
      .filter((s) => visibleTo(s.audience, audience))
      .map((s) => ({
        key: s.key,
        kind: s.kind,
        priority: Math.trunc(s.priority),
        dueAt: s.dueAt,
        nodeId: s.nodeId ?? null,
        personId: s.personId ?? null,
        summary: s.summary ?? null,
        visibility: s.audience,
      })),
    running: q.running() ?? null,
    nextWake: q.nextWake() ?? null,
  };
}

const FRONT_WINDOW_MS = 7 * 86_400_000;

/** The senses: live from the adapters, or the last stored event per source. */
export function readFronts(db: Db, providers: MindApiProviders, nowMs: number): Fronts {
  const p = providers.fronts;
  if (p)
    return {
      live: true,
      items: p.fronts().map((f) => ({
        source: f.source,
        name: f.name ?? null,
        connected: f.connected,
        lastEventAt: f.lastEventAt ?? null,
        backlog: f.backlog === undefined ? null : Math.max(0, Math.trunc(f.backlog)),
        detail: f.detail ?? null,
      })),
    };
  const rows = db
    .prepare<[number], { source: string; ts: string }>(
      'SELECT source, max(ts) AS ts FROM events WHERE ts_ms >= ? GROUP BY source ORDER BY source',
    )
    .all(nowMs - FRONT_WINDOW_MS);
  return {
    live: false,
    items: rows.map((r) => ({
      source: r.source,
      name: null,
      connected: null,
      lastEventAt: new Date(r.ts).toISOString(),
      backlog: null,
      detail: null,
    })),
  };
}

// ── conversations ──

/** Messages each conversation carries by default, and the characters kept of each. */
const RECENT_MESSAGES = 5;
const EXCERPT_CHARS = 200;

/** A conversation counts as active with a message in this window. */
export const ACTIVE_CONVERSATION_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

const laneKind = (lane: string): ConversationItem['kind'] =>
  lane.includes(':dm:')
    ? 'dm'
    : lane.includes(':ch:')
      ? 'channel'
      : lane.startsWith('web:talk:')
        ? 'talk'
        : 'other';

/** Conversations (lanes with messages in the last day, or the given lanes), the most recent first. */
export function readConversations(
  db: Db,
  laneName: LaneNamer,
  q: { active?: boolean; audience?: Audience; limit: number; messages?: number },
  nowMs: number,
): ConversationItem[] {
  const recentN = q.messages ?? RECENT_MESSAGES;
  const recent = db.prepare<
    [string, number],
    {
      ts: string;
      role: 'user' | 'yuki';
      person_id: string | null;
      text: string;
      visibility_json: string;
    }
  >(
    'SELECT ts, role, person_id, text, visibility_json FROM messages WHERE channel = ? ORDER BY ts DESC, rowid DESC LIMIT ?',
  );
  const since = new Date(nowMs - DAY_MS).toISOString();
  const lanes = db
    .prepare<[string], { channel: string; last: string }>(
      'SELECT channel, max(ts) AS last FROM messages WHERE ts >= ? GROUP BY channel ORDER BY last DESC',
    )
    .all(since);
  const lastMsg = db.prepare<
    [string],
    { role: 'user' | 'yuki'; run_id: string | null; visibility_json: string }
  >(
    'SELECT role, run_id, visibility_json FROM messages WHERE channel = ? ORDER BY ts DESC, rowid DESC LIMIT 1',
  );
  const lastMood = db.prepare<[string], { mood: string | null; run_id: string | null }>(
    "SELECT mood, run_id FROM messages WHERE channel = ? AND role = 'yuki' ORDER BY ts DESC, rowid DESC LIMIT 1",
  );
  const count = db.prepare<[string, string], { n: number }>(
    'SELECT count(*) AS n FROM messages WHERE channel = ? AND ts >= ?',
  );
  const people = db.prepare<[string, string], { id: string; name: string | null }>(
    `SELECT DISTINCT m.person_id AS id, p.display_name AS name FROM messages m
       LEFT JOIN persons p ON p.id = m.person_id
     WHERE m.channel = ? AND m.ts >= ? AND m.person_id IS NOT NULL ORDER BY m.person_id`,
  );
  const out: ConversationItem[] = [];
  for (const l of lanes) {
    const last = lastMsg.get(l.channel);
    if (!last) continue;
    const visibility = label(last.visibility_json);
    if (!visibleTo(visibility, q.audience)) continue;
    const active = nowMs - Date.parse(l.last) <= ACTIVE_CONVERSATION_MS;
    if (q.active !== undefined && q.active !== active) continue;
    const mood = lastMood.get(l.channel);
    out.push({
      lane: l.channel,
      laneName: laneTitle(laneName, l.channel),
      kind: laneKind(l.channel),
      active,
      lastMessageAt: new Date(l.last).toISOString(),
      lastSpeaker: last.role,
      people: people.all(l.channel, since),
      messages24h: count.get(l.channel, since)?.n ?? 0,
      lastRunId: mood?.run_id ?? null,
      lastMood: mood?.mood ?? null,
      ...(recentN > 0
        ? {
            recent: recent
              .all(l.channel, recentN)
              .filter((m) => visibleTo(label(m.visibility_json), q.audience))
              .reverse()
              .map((m) => ({
                at: new Date(m.ts).toISOString(),
                role: m.role,
                personId: m.person_id,
                text: m.text.slice(0, EXCERPT_CHARS),
              })),
          }
        : {}),
      visibility,
    });
    if (out.length >= q.limit) break;
  }
  return out;
}

// ── State ──

/**
 * The State block as a run trace carries it (`trace.state`): the text, its tokens, the items
 * with their scores (either `items` or parallel `ids`/`scores`) and what was left out.
 */
const traceStateSchema = z.object({
  text: z.string(),
  tokens: z.number(),
  items: z
    .array(
      z.object({
        id: z.string(),
        section: z.string().optional(),
        score: z.number().optional(),
      }),
    )
    .optional(),
  ids: z.array(z.string()).optional(),
  scores: z.union([z.array(z.number()), z.record(z.string(), z.number())]).optional(),
  leftOut: z.array(z.object({ id: z.string(), score: z.number().optional() })).optional(),
  personId: z.string().optional(),
});

/** The State block of one run trace, if it has one. */
export function stateOfTrace(
  trace: unknown,
  meta: { runId: string; kind: string; lane: string | null; at: string; personId: string | null },
  laneName: LaneNamer,
): StateBlockRecord | undefined {
  if (typeof trace !== 'object' || trace === null || !('state' in trace)) return undefined;
  const s = traceStateSchema.safeParse(trace.state);
  if (!s.success) return undefined;
  const v = s.data;
  const items =
    v.items?.map((i) => ({ id: i.id, section: i.section ?? null, score: i.score ?? null })) ??
    (v.ids ?? []).map((id, i) => {
      const sc = Array.isArray(v.scores) ? v.scores[i] : v.scores?.[id];
      return { id, section: null, score: sc ?? null };
    });
  const vis = (trace as { visibility?: unknown }).visibility;
  return {
    runId: meta.runId,
    at: meta.at,
    kind: meta.kind,
    lane: meta.lane,
    laneName: meta.lane !== null ? laneTitle(laneName, meta.lane) : null,
    personId: v.personId ?? meta.personId,
    tokens: Math.max(0, Math.round(v.tokens)),
    text: v.text,
    items,
    leftOut: (v.leftOut ?? []).map((l) => ({ id: l.id, score: l.score ?? null })),
    visibility: parse(z.custom<Visibility>(), JSON.stringify(vis ?? null), {
      kind: 'private',
      audience: [],
    }),
  };
}

const STATE_SCAN_RUNS = 300;
const STATE_WINDOW_MS = 7 * DAY_MS;

type RunMetaRow = {
  id: string;
  kind: string;
  lane: string | null;
  person_id: string | null;
  started_at: string;
  taint_json: string;
};

/** Read the State block of each run that has one, in the given runs. */
export function statesOfRuns(
  rows: readonly RunMetaRow[],
  traces: Pick<TraceStore, 'read'>,
  laneName: LaneNamer,
): StateBlockRecord[] {
  const out: StateBlockRecord[] = [];
  for (const r of rows) {
    const t = traces.read(r.id, { kind: 'operator' });
    if (!t) continue;
    const s = stateOfTrace(
      t,
      { runId: r.id, kind: r.kind, lane: r.lane, at: r.started_at, personId: r.person_id },
      laneName,
    );
    if (s) out.push({ ...s, visibility: t.visibility });
  }
  return out;
}

/** The last State block per lane (and person), newest first. */
export function readMindState(
  db: Db,
  traces: Pick<TraceStore, 'read'> | undefined,
  laneName: LaneNamer,
  q: { audience?: Audience; person?: string; lane?: string },
  nowMs: number,
): { items: StateBlockRecord[]; available: boolean } {
  if (!traces) return { items: [], available: false };
  const where = ['started_at >= ?'];
  const params: string[] = [new Date(nowMs - STATE_WINDOW_MS).toISOString()];
  if (q.person !== undefined) {
    where.push('person_id = ?');
    params.push(q.person);
  }
  if (q.lane !== undefined) {
    where.push('lane = ?');
    params.push(q.lane);
  }
  const rows = db
    .prepare<(string | number)[], RunMetaRow>(
      `SELECT id, kind, lane, person_id, started_at, taint_json FROM runs WHERE ${where.join(' AND ')}
       ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(...params, STATE_SCAN_RUNS);
  const seen = new Set<string>();
  const items: StateBlockRecord[] = [];
  for (const r of rows) {
    const key = `${r.lane ?? ''}|${r.person_id ?? ''}`;
    if (seen.has(key)) continue;
    const [s] = redactForgottenStates(db, statesOfRuns([r], traces, laneName));
    if (!s || !visibleTo(s.visibility, q.audience)) continue;
    seen.add(key);
    items.push(s);
  }
  const ref = nodeRefs(
    db,
    items.flatMap((s) => [...s.items, ...s.leftOut].map((i) => i.id)),
    q.audience,
  );
  return {
    items: items.map((s) => ({
      ...s,
      items: s.items.map((i) => ({ ...i, ...ref(i.id) })),
      leftOut: s.leftOut.map((i) => ({ ...i, ...ref(i.id) })),
    })),
    available: true,
  };
}

// ── attention ──

/** What the "needs you" list reads besides the database. */
export type AttentionSources = {
  providers: MindApiProviders;
  budget?: { level: string; spentUsd: number; dailyUsd: number } | undefined;
  backup?: { failed: boolean; detail: string | null; at: string | null } | undefined;
  /** Open promises of the current construction marked stale (until they are commitments). */
  stalePromises?: readonly { id: string; content: string; at: string }[] | undefined;
};

const SEVERITY_ORDER = { alert: 0, warn: 1, info: 2 } as const;
const STALE_COMMITMENT_MS = 3 * DAY_MS;
/** Longest post text shown with a waiting post. */
const ATTENTION_TEXT_CHARS = 2000;
/** The posts of a content version, as far as the waiting list needs them. */
const postsSchema = z.object({ posts: z.array(z.object({ text: z.string() })).min(1) });

/** Everything that needs the owner, computed on the server, the most urgent first. */
/** The text of a content item's newest version (its posts, one per paragraph); undefined when none. */
function latestPostText(db: Db, nodeId: string): string | undefined {
  const row = db
    .prepare<[string], { body_json: string }>(
      'SELECT body_json FROM content_versions WHERE node_id = ? ORDER BY n DESC LIMIT 1',
    )
    .get(nodeId);
  if (!row) return undefined;
  const body = postsSchema.safeParse(safeJson(row.body_json));
  if (!body.success) return undefined;
  const text = body.data.posts.map((p) => p.text).join('\n\n');
  return text.length > ATTENTION_TEXT_CHARS ? `${text.slice(0, ATTENTION_TEXT_CHARS)}…` : text;
}

/** How old a Discord account is, in words ("4 years old", "3 months old", "new"). */
function accountAge(createdAt: string, nowMs: number): string {
  const days = (nowMs - Date.parse(createdAt)) / 86_400_000;
  if (!Number.isFinite(days) || days < 30) return 'new';
  if (days < 365) {
    const m = Math.floor(days / 30);
    return `${String(m)} ${m === 1 ? 'month' : 'months'} old`;
  }
  const y = Math.floor(days / 365);
  return `${String(y)} ${y === 1 ? 'year' : 'years'} old`;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function readAttention(
  db: Db,
  src: AttentionSources,
  audience: Audience | undefined,
  nowMs: number,
  ownerId: string | undefined,
): Attention {
  const items: AttentionItem[] = [];
  const add = (i: AttentionItem): void => {
    if (visibleTo(i.visibility, audience)) items.push(i);
  };
  const nodes = readMindNodes(
    db,
    {
      types: ['ask', 'capability', 'gap', 'content', 'commitment'],
      ...(audience ? { audience } : {}),
    },
    2000,
  );
  for (const n of nodes) {
    const ref = { type: 'mind_node', id: n.id };
    const at = n.updatedAt;
    if (n.type === 'ask' && (n.status === 'pending' || n.status === 'asked')) {
      const toOwner =
        ownerId === undefined ||
        n.people.length === 0 ||
        n.people.some((p) => p.personId === ownerId);
      if (toOwner)
        add({
          id: `owner_ask:${n.id}`,
          kind: 'owner_ask',
          severity: 'warn',
          title: n.title,
          detail: str(n.data.why),
          at,
          ref,
          visibility: n.visibility,
          ...(n.body !== '' && n.body !== n.title ? { show: { said: n.body } } : {}),
        });
    } else if (n.type === 'capability' && (n.status === 'requested' || n.status === 'missing')) {
      add({
        id: `capability_request:${n.id}`,
        kind: 'capability_request',
        severity: 'info',
        title: str(n.data.name) ?? n.title,
        detail: str(n.data.purpose),
        at,
        ref,
        visibility: n.visibility,
      });
    } else if (n.type === 'gap' && (n.status === 'raised' || n.status === 'observed')) {
      add({
        id: `capability_gap:${n.id}`,
        kind: 'capability_gap',
        severity: n.status === 'raised' ? 'warn' : 'info',
        title: str(n.data.capability) ?? n.title,
        detail: str(n.data.detail) ?? (n.body !== '' ? n.body : null),
        at,
        ref,
        visibility: n.visibility,
      });
    } else if (n.type === 'content' && (n.status === 'review' || n.status === 'failed')) {
      const text = latestPostText(db, n.id);
      add({
        id: `content_review:${n.id}`,
        kind: 'content_review',
        severity: n.status === 'failed' ? 'warn' : 'info',
        title: n.title,
        detail: n.status,
        at,
        ref,
        visibility: n.visibility,
        ...(text !== undefined ? { show: { text } } : {}),
      });
    } else if (n.type === 'commitment' && !COMMITMENT_DONE.has(n.status) && n.phase !== 'closed') {
      const due = n.dueAt !== null ? Date.parse(n.dueAt) : NaN;
      const overdue = !Number.isNaN(due) && due < nowMs;
      const quiet = nowMs - Date.parse(n.updatedAt) > STALE_COMMITMENT_MS;
      // The loop let a step on it go after its retries (the budget, a failing model).
      const gaveUp = typeof n.data.gaveUpAt === 'string';
      if (overdue || quiet || gaveUp)
        add({
          id: `stale_commitment:${n.id}`,
          kind: 'stale_commitment',
          severity: overdue || gaveUp ? 'warn' : 'info',
          title: n.title,
          detail: gaveUp
            ? 'background work gave up'
            : overdue
              ? 'overdue'
              : 'no progress for 3 days',
          at,
          ref,
          visibility: n.visibility,
        });
    }
  }
  for (const p of src.stalePromises ?? [])
    add({
      id: `stale_commitment:${p.id}`,
      kind: 'stale_commitment',
      severity: 'info',
      title: p.content,
      detail: 'stale promise',
      at: p.at,
      ref: { type: 'promise', id: p.id },
      // The owner's own list: promises reach this route only on the owner's token.
      visibility: ownerId !== undefined ? privateTo(ownerId) : PUBLIC,
    });
  const merges = db
    .prepare<[], { id: string; created_at: string; kind: string; visibility_json: string }>(
      "SELECT id, created_at, kind, visibility_json FROM merge_proposals WHERE status = 'open' ORDER BY created_at",
    )
    .all();
  for (const m of merges)
    add({
      id: `merge:${m.id}`,
      kind: 'merge',
      severity: 'info',
      title: `merge proposal (${m.kind})`,
      detail: null,
      at: new Date(m.created_at).toISOString(),
      ref: { type: 'merge', id: m.id },
      visibility: label(m.visibility_json),
    });
  // Requests to talk on the talk page wait for the owner alone.
  const applicants = db
    .prepare<
      [],
      {
        person_id: string;
        discord_name: string;
        account_created_at: string;
        adult_confirmed_at: string;
        applied_at: string;
      }
    >(
      "SELECT person_id, discord_name, account_created_at, adult_confirmed_at, applied_at FROM talk_applicants WHERE status = 'pending' ORDER BY applied_at",
    )
    .all();
  for (const a of applicants)
    add({
      id: `talk_request:${a.person_id}`,
      kind: 'talk_request',
      severity: 'warn',
      title: `Let in ${a.discord_name}?`,
      detail: null,
      at: a.applied_at,
      ref: { type: 'talk_applicant', id: a.person_id },
      visibility: ownerId !== undefined ? privateTo(ownerId) : PUBLIC,
      show: {
        facts: [
          {
            label: 'Discord',
            value: `${a.discord_name}, ${accountAge(a.account_created_at, nowMs)}`,
          },
          { label: '18+', value: 'confirmed' },
        ],
      },
    });
  const proposals = db
    .prepare<[], { id: string; ts: string; target: string }>(
      "SELECT id, ts, target FROM proposals WHERE status = 'open' ORDER BY ts",
    )
    .all();
  for (const p of proposals)
    add({
      id: `persona_request:${p.id}`,
      kind: 'persona_request',
      severity: 'info',
      title: `change proposed to ${p.target}`,
      detail: null,
      at: new Date(p.ts).toISOString(),
      ref: { type: 'proposal', id: p.id },
      // Proposals touch the owner's persona files: never for another audience.
      visibility: ownerId !== undefined ? privateTo(ownerId) : PUBLIC,
    });
  const ownerOnly: Visibility = ownerId !== undefined ? privateTo(ownerId) : PUBLIC;
  if (src.budget && src.budget.level !== 'ok')
    add({
      id: 'budget:today',
      kind: 'budget',
      severity: src.budget.level === 'exhausted' || src.budget.level === 'over' ? 'alert' : 'warn',
      title: `budget ${src.budget.level}`,
      detail: `${src.budget.spentUsd.toFixed(2)} of ${src.budget.dailyUsd.toFixed(2)} USD`,
      at: null,
      ref: null,
      visibility: ownerOnly,
    });
  if (src.backup?.failed === true)
    add({
      id: 'backup:last',
      kind: 'backup',
      severity: 'alert',
      title: 'backup failed',
      detail: src.backup.detail,
      at: src.backup.at,
      ref: null,
      visibility: ownerOnly,
    });
  for (const extra of src.providers.attention?.() ?? []) add({ ...extra, ref: null });
  const update = src.providers.update?.();
  if (update)
    add({
      id: `update:${update.available}`,
      kind: 'update',
      severity: 'info',
      title: `update ${update.current} → ${update.available}`,
      detail: null,
      at: update.at ?? null,
      ref: null,
      visibility: ownerOnly,
    });
  items.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (b.at ?? '').localeCompare(a.at ?? '') ||
      (a.id < b.id ? -1 : 1),
  );
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  return { items, counts };
}

// ── health activity ──

const HOUR_MS = 3_600_000;
/** Run kinds that are conversations, not background jobs. */
const TURN_KINDS = new Set(['chat', 'proactive']);

/** Steps and model calls per hour, job history, and the last doctor check. */
export function readHealthActivity(
  db: Db,
  providers: MindApiProviders,
  q: { hours: number; days: number },
  nowMs: number,
): HealthActivity {
  const end = Math.floor(nowMs / HOUR_MS) * HOUR_MS + HOUR_MS;
  const start = end - q.hours * HOUR_MS;
  const hours = Array.from({ length: q.hours }, (_, i) => ({
    hour: new Date(start + i * HOUR_MS).toISOString(),
    steps: 0,
    llmSteps: 0,
    llmCalls: 0,
    llmErrors: 0,
    costUsd: 0,
  }));
  const at = (ms: number) => hours[Math.floor((ms - start) / HOUR_MS)];
  for (const s of db
    .prepare<[number, number], { ts_ms: number; llm: number }>(
      `SELECT ts_ms, (run_id IS NOT NULL OR coalesce(cost_usd, 0) > 0) AS llm FROM mind_steps WHERE ts_ms >= ? AND ts_ms < ?`,
    )
    .all(start, end)) {
    const h = at(s.ts_ms);
    if (!h) continue;
    h.steps++;
    if (s.llm === 1) h.llmSteps++;
  }
  for (const c of db
    .prepare<[number, number], { ts_ms: number; outcome: string; cost_usd: number }>(
      'SELECT ts_ms, outcome, cost_usd FROM llm_calls WHERE ts_ms >= ? AND ts_ms < ?',
    )
    .all(start, end)) {
    const h = at(c.ts_ms);
    if (!h) continue;
    h.llmCalls++;
    if (c.outcome !== 'ok') h.llmErrors++;
    h.costUsd += c.cost_usd;
  }
  for (const h of hours) h.costUsd = Math.round(h.costUsd * 1e6) / 1e6;
  const since = new Date(nowMs - q.days * DAY_MS).toISOString();
  const byKind = new Map<
    string,
    { runs: number; failures: number; lastRunAt: string | null; lastOutcome: string | null }
  >();
  for (const r of db
    .prepare<[string], { kind: string; runs: number; failures: number; last: string | null }>(
      `SELECT kind, count(*) AS runs,
         sum(CASE WHEN error IS NOT NULL OR outcome IN ('error', 'failed', 'interrupted', 'llm_error') THEN 1 ELSE 0 END) AS failures,
         max(started_at) AS last
       FROM runs WHERE started_at >= ? GROUP BY kind`,
    )
    .all(since)) {
    if (TURN_KINDS.has(r.kind)) continue;
    byKind.set(r.kind, {
      runs: r.runs,
      failures: r.failures,
      lastRunAt: r.last,
      lastOutcome: null,
    });
  }
  for (const j of db
    .prepare<[], { name: string; last_run_at: string | null; last_outcome: string | null }>(
      'SELECT name, last_run_at, last_outcome FROM jobs',
    )
    .all()) {
    const k = byKind.get(j.name) ?? { runs: 0, failures: 0, lastRunAt: null, lastOutcome: null };
    k.lastRunAt = j.last_run_at ?? k.lastRunAt;
    k.lastOutcome = j.last_outcome;
    byKind.set(j.name, k);
  }
  const iso = (t: string | null): string | null => (t === null ? null : new Date(t).toISOString());
  return {
    hours,
    jobs: [...byKind.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([name, v]) => ({ name, ...v, lastRunAt: iso(v.lastRunAt) })),
    doctor: providers.doctor?.() ?? null,
    today: providers.today?.() ?? null,
  };
}
