import type { PersonId } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import type { Audience } from '@yuki/memory';

/**
 * The read side of the mind store that the context assembler needs, as
 * types only. The store itself lives in `@yuki/memory`; these names follow its
 * contract (`MindStore`, `PersonNow`, `SelfNow`, `MindEventView`) so the
 * daemon can hand the real store in unchanged. Nothing here reads the
 * database: the assembler only ever sees what the store returns.
 */

/** Every node type of the mind. */
export type MindNodeKind =
  | 'curiosity'
  | 'opinion'
  | 'project'
  | 'habit'
  | 'spark'
  | 'note'
  | 'content'
  | 'commitment'
  | 'deliverable'
  | 'situation'
  | 'fact'
  | 'impression'
  | 'ask'
  | 'result'
  | 'capability'
  | 'gap'
  | 'episode'
  | 'person';

/** Where a node is in its life. */
export type MindNodePhase = 'active' | 'waiting' | 'done' | 'closed';

/** How a person is tied to a node. */
export type MindPersonRole = 'about' | 'owed_to' | 'from' | 'audience';

/** One mind node as the store returns it through an audience. */
export type MindNodeView = {
  id: string;
  type: MindNodeKind;
  title: string;
  body: string;
  /** Per-type status (e.g. commitment `in_progress`, deliverable `ready`, situation `ongoing`). */
  status: string;
  phase: MindNodePhase;
  /** Free per-type data (validated by the store). */
  data: Record<string, unknown>;
  visibility: Visibility;
  createdAt: string;
  updatedAt: string;
  /** The one canonical due time, computed when the node was written. */
  dueAt: string | null;
  /** When it ends (a situation, a running activity). */
  endsAt: string | null;
  /** When it was handed to the person (a deliverable). */
  deliveredAt: string | null;
  /** 0–1 activation; decays with time. */
  activation: number;
  people: readonly { personId: PersonId; role: MindPersonRole }[];
};

/** One edge between two nodes (only the kinds reconciliation reads). */
export type MindEdgeView = {
  fromId: string;
  toId: string;
  /** `fulfils`, `produced`, `supersedes`, `blocked_by`, `concerns`, `derived_from`, … */
  kind: string;
};

/** What is going on with one person, read through an audience. */
export type PersonNowView = {
  commitments: readonly MindNodeView[];
  deliverables: readonly MindNodeView[];
  situations: readonly MindNodeView[];
  asks: readonly MindNodeView[];
  facts: readonly MindNodeView[];
  impression: MindNodeView | null;
  label: Visibility;
  /** Edges among these nodes (fulfils, supersedes, produced); absent: reconciliation uses statuses only. */
  edges?: readonly MindEdgeView[];
};

/** Her own state, read through an audience. */
export type SelfNowView = {
  focus: readonly MindNodeView[];
  results: readonly MindNodeView[];
  gaps: readonly MindNodeView[];
  capabilities: readonly MindNodeView[];
  introductions: readonly MindNodeView[];
  label: Visibility;
};

/** One mind event (something that happened to a node). */
export type MindEventItem = {
  ts: string;
  nodeId: string;
  nodeType: MindNodeKind;
  title: string;
  type: string;
  summary: string;
  /** The event's label; when the store gives it the assembler checks it again. */
  visibility?: Visibility;
};

/** One ranked working-set item. */
export type WorkingItemView = { node: MindNodeView; score: number; why: readonly string[] };

/** The store's ranked working set for a focus. */
export type WorkingSetView = {
  items: readonly WorkingItemView[];
  leftOut: readonly { id: string; score: number }[];
  label: Visibility;
};

/** The store methods the assembler reads. */
export interface MindStateSource {
  personNow(personId: PersonId, audience: Audience, nowMs: number): PersonNowView;
  selfNow(audience: Audience, nowMs: number): SelfNowView;
  since(audience: Audience, sinceMs: number, personId?: PersonId): readonly MindEventItem[];
  workingSet?(
    focus: { text: string; personId?: PersonId; lane?: string },
    audience: Audience,
    k: number,
    nowMs: number,
  ): WorkingSetView;
}
