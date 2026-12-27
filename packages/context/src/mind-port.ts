import type { Visibility } from '@yuki/events';
import type {
  MindEventView,
  MindNode,
  MindStore,
  PersonNow,
  SelfNow,
  WorkingSet,
} from '@yuki/memory';

/**
 * The read side of the mind store that the context assembler needs. The
 * store lives in `@yuki/memory`; the assembler only ever sees what it returns
 * and checks every item against the audience again.
 */

/** One mind node as the store returns it through an audience. */
export type MindNodeView = MindNode;

/** One edge between two nodes (only the kinds reconciliation reads). */
export type MindEdgeView = {
  fromId: string;
  toId: string;
  /** `fulfils`, `produced`, `supersedes`, … */
  kind: string;
};

/**
 * What is going on with one person. `edges` among these nodes (fulfils,
 * supersedes, produced) are read when the store gives them; without them
 * reconciliation uses statuses and node data only.
 */
export type PersonNowView = Omit<PersonNow, 'edges'> & { edges?: readonly MindEdgeView[] };

/** Her own state, read through an audience. */
export type SelfNowView = SelfNow;

/** One mind event; when it carries its label the assembler checks it again. */
export type MindEventItem = Omit<MindEventView, 'visibility'> & { visibility?: Visibility };

/** The store's ranked working set for a focus. */
export type WorkingSetView = WorkingSet;

/** The store methods the assembler reads (the working set is optional). */
export type MindStateSource = {
  personNow(...args: Parameters<MindStore['personNow']>): PersonNowView;
  selfNow: MindStore['selfNow'];
  since(...args: Parameters<MindStore['since']>): readonly MindEventItem[];
  workingSet?: MindStore['workingSet'];
};
