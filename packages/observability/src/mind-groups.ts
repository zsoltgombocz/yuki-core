import { questionLoops, type Db } from '@yuki/memory';
import type { MindGraph, MindNodeDetail } from './contracts.js';
import { toNode, type NodeRow } from './mind-rows.js';

/*
 * Groupings of the mind graph for the owner's Mind page, all read-only and computed from what is
 * stored: the questions she asked again and again (one node with "asked N times"), the topics a
 * line of questions belongs to (labelled bubbles), and how a question grew from earlier ones.
 */

type Node = MindGraph['nodes'][number];
/** What the groupings read of a node (a graph node or a monitor item). */
export type GroupNode = Pick<
  Node,
  'id' | 'type' | 'title' | 'status' | 'data' | 'createdAt' | 'visibility'
>;
/** What the groupings read of a link. */
export type GroupEdge = { from: string; to: string };
type Loop = NonNullable<MindGraph['loops']>[number];
type Topic = NonNullable<MindGraph['topics']>[number];
type StepNode = NonNullable<MindNodeDetail['path']>[number];

/** Open statuses of a question: the loop is shown on the newest one still open. */
const OPEN = new Set(['open', 'pending', 'active', 'asked']);
/** Longest topic label, cut at a word end. */
const LABEL_CHARS = 40;
/** Longest "what she found" line. */
const FOUND_CHARS = 160;
/** Most questions followed back for "how she got here". */
const MAX_PATH = 20;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

/** The question a curiosity asks (its stored question, else its title). */
export const questionOf = (n: Pick<Node, 'data' | 'title'>): string =>
  str(n.data.question) ?? n.title;

/** Text cut to `max` characters at a word end, with an ellipsis when cut. */
export function cut(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const at = head.lastIndexOf(' ');
  return `${(at > max / 2 ? head.slice(0, at) : head).replace(/[\s,.;:!?-]+$/, '')}…`;
}

/** What she found, in one line: the first sentence of a question's stored answer. */
export function foundOf(n: Pick<Node, 'data'>): string | null {
  const answer = str(n.data.answer);
  if (answer === undefined) return null;
  const first = /^(.+?[.!?])(\s|$)/.exec(answer)?.[1] ?? answer;
  return cut(first, FOUND_CHARS);
}

/** A node in a short list. */
export function stepNode(n: Node): StepNode {
  return {
    id: n.id,
    type: n.type,
    title: n.title,
    status: n.status,
    createdAt: n.createdAt,
    found: foundOf(n),
  };
}

/**
 * The loops among the curiosities: rewordings of one question asked within a week of each
 * other, grouped only inside one privacy label.
 */
export function mindLoops(nodes: readonly GroupNode[]): Loop[] {
  const curiosities = nodes.filter((n) => n.type === 'curiosity');
  const byId = new Map(curiosities.map((n) => [n.id, n]));
  return questionLoops(
    curiosities.map((n) => ({
      id: n.id,
      text: questionOf(n),
      createdAt: n.createdAt,
      group: JSON.stringify(n.visibility),
    })),
  ).flatMap(({ memberIds }) => {
    const members = memberIds.flatMap((id) => {
      const n = byId.get(id);
      return n ? [n] : [];
    });
    const first = members[0];
    const newest = members.at(-1);
    if (first === undefined || newest === undefined) return [];
    const open = [...members].reverse().find((n) => OPEN.has(n.status));
    return [
      {
        id: `loop:${first.id}`,
        count: members.length,
        representativeId: (open ?? newest).id,
        memberIds: members.map((n) => n.id),
      },
    ];
  });
}

/**
 * The topics: a curiosity belongs to the question its line started from (`data.topic`, else
 * itself); any other node to the topic most of its linked curiosities belong to. Topics of two or
 * more nodes come back, labelled with that first question.
 */
export function topicAssignments(
  nodes: readonly Pick<GroupNode, 'id' | 'type' | 'data'>[],
  edges: readonly GroupEdge[],
): Map<string, string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const topicOf = new Map<string, string>();
  for (const n of nodes) if (n.type === 'curiosity') topicOf.set(n.id, str(n.data.topic) ?? n.id);
  const votes = new Map<string, Map<string, number>>();
  const vote = (nodeId: string, topic: string): void => {
    const v = votes.get(nodeId) ?? new Map<string, number>();
    v.set(topic, (v.get(topic) ?? 0) + 1);
    votes.set(nodeId, v);
  };
  for (const e of edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) continue;
    const ta = topicOf.get(a.id);
    const tb = topicOf.get(b.id);
    if (ta !== undefined && b.type !== 'curiosity' && b.type !== 'person') vote(b.id, ta);
    if (tb !== undefined && a.type !== 'curiosity' && a.type !== 'person') vote(a.id, tb);
  }
  for (const [nodeId, v] of votes) {
    const best = [...v.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
    if (best) topicOf.set(nodeId, best[0]);
  }
  return topicOf;
}

/**
 * The topics: a curiosity belongs to the question its line started from (`data.topic`, else
 * itself); any other node to the topic most of its linked curiosities belong to. Topics of two or
 * more nodes come back, labelled with that first question.
 */
export function mindTopics(
  nodes: readonly Pick<GroupNode, 'id' | 'type' | 'data' | 'title'>[],
  edges: readonly GroupEdge[],
): Topic[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const members = new Map<string, string[]>();
  for (const [nodeId, topic] of topicAssignments(nodes, edges)) {
    const list = members.get(topic) ?? [];
    list.push(nodeId);
    members.set(topic, list);
  }
  return [...members.entries()]
    .filter(([, ids]) => ids.length >= 2)
    .map(([id, nodeIds]) => {
      const root = byId.get(id);
      return {
        id,
        label: cut(root ? questionOf(root) : 'Earlier question', LABEL_CHARS),
        nodeIds: nodeIds.sort(),
      };
    })
    .sort((a, b) => b.nodeIds.length - a.nodeIds.length || a.id.localeCompare(b.id));
}

const nodeRow = (db: Db, id: string): Node | undefined => {
  const r = db.prepare<[string], NodeRow>('SELECT * FROM mind_nodes WHERE id = ?').get(id);
  return r ? toNode(r) : undefined;
};

/**
 * How she got here: the questions a node grew from (`spawned_from` links, followed back), the
 * first one first. Only nodes with the node's own privacy label or a wider one it may show
 * are followed: a link into another compartment ends the path.
 */
export function nodePath(db: Db, node: Node): StepNode[] {
  const label = JSON.stringify(node.visibility);
  const out: Node[] = [];
  const seen = new Set([node.id]);
  let at = node.id;
  for (let i = 0; i < MAX_PATH; i++) {
    const link = db
      .prepare<[string], { to_id: string }>(
        "SELECT to_id FROM mind_edges WHERE from_id = ? AND kind = 'spawned_from' ORDER BY created_at LIMIT 1",
      )
      .get(at);
    if (!link || seen.has(link.to_id)) break;
    const parent = nodeRow(db, link.to_id);
    if (!parent) break;
    const pl = JSON.stringify(parent.visibility);
    if (pl !== label && parent.visibility.kind !== 'public') break;
    seen.add(parent.id);
    out.push(parent);
    at = parent.id;
  }
  return out.reverse().map(stepNode);
}

/** The loop a question belongs to, with its members, when it repeats. */
export function nodeLoop(db: Db, node: Node): MindNodeDetail['loop'] {
  if (node.type !== 'curiosity') return undefined;
  const label = JSON.stringify(node.visibility);
  const rows = db
    .prepare<[], NodeRow>("SELECT * FROM mind_nodes WHERE type = 'curiosity'")
    .all()
    .map(toNode)
    .filter((n) => JSON.stringify(n.visibility) === label);
  const loop = mindLoops(rows.some((n) => n.id === node.id) ? rows : [...rows, node]).find((l) =>
    l.memberIds.includes(node.id),
  );
  if (!loop) return undefined;
  const byId = new Map(rows.map((n) => [n.id, n]));
  return {
    id: loop.id,
    count: loop.count,
    representativeId: loop.representativeId,
    members: loop.memberIds.flatMap((id) => {
      const n = byId.get(id) ?? (id === node.id ? node : undefined);
      return n ? [stepNode(n)] : [];
    }),
  };
}
