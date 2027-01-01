import { err, ok, type AppError, type PersonId, type Result } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import { z } from 'zod';
import type { MindChangeMeta, MindError, MindNode, MindRepository } from './mind.js';
import type { Audience, Taint } from './visibility.js';

/**
 * Node types of the mind graph. The database does not restrict them (no CHECK):
 * this list and {@link mindNodeTypeSchema} are the only place they are decided,
 * so a new type needs no table rebuild.
 *
 * - `curiosity`, `opinion`, `project`, `habit`, `spark`, `note`: her inner life.
 * - `content`: an item of her content hub.
 * - `commitment`: something she said she would do for someone.
 * - `deliverable`: finished work for someone, until it is handed over.
 * - `situation`: something going on in someone's life, with a time.
 * - `fact`: a fact about a person; `impression`: her own picture of a person.
 * - `ask`: a question she wants to put to the owner or to a person.
 * - `result`: what a piece of research found.
 * - `capability`: one of her abilities and how it has been going; `gap`: what she lacks.
 * - `episode`: something that happened (a conversation turn, a percept, an introduction).
 * - `person`: one anchor per person, for links.
 */
export const MIND_NODE_TYPES = [
  'curiosity',
  'opinion',
  'project',
  'habit',
  'spark',
  'note',
  'content',
  'commitment',
  'deliverable',
  'situation',
  'fact',
  'impression',
  'ask',
  'result',
  'capability',
  'gap',
  'episode',
  'person',
] as const;
/** A node type. */
export type MindNodeType = (typeof MIND_NODE_TYPES)[number];
/** Validates a node type before it is written. */
export const mindNodeTypeSchema = z.enum(MIND_NODE_TYPES);

/** Edge kinds of the mind graph (validated in code, like the node types). */
export const MIND_EDGE_KINDS = [
  'spawned_from',
  'related_to',
  'revised_by',
  'triggered_by',
  'answered_by',
  'about_person',
  'fulfils',
  'produced',
  'supersedes',
  'blocked_by',
  'concerns',
  'derived_from',
] as const;
/** An edge kind. */
export type MindEdgeKind = (typeof MIND_EDGE_KINDS)[number];
/** Validates an edge kind before it is written. */
export const mindEdgeKindSchema = z.enum(MIND_EDGE_KINDS);

/** Where a node stands, across types: indexed, so "what is live" is one query. */
export type MindPhase = 'active' | 'waiting' | 'done' | 'closed';
/** The phases. */
export const MIND_PHASES = ['active', 'waiting', 'done', 'closed'] as const;

/** How a person stands to a node. */
export type PersonRole = 'about' | 'owed_to' | 'from' | 'audience';
/** The person roles. */
export const PERSON_ROLES = ['about', 'owed_to', 'from', 'audience'] as const;

/** A person linked to a node. */
export type MindNodePerson = { personId: PersonId; role: PersonRole };

/**
 * One type's lifecycle: every status, its phase, and the moves allowed from it.
 * A status missing from `moves` (or with an empty list) is final.
 */
type Lifecycle = {
  statuses: Readonly<Record<string, MindPhase>>;
  moves: Readonly<Record<string, readonly string[]>>;
};

/**
 * The per-type move tables. `transition` refuses a move that is not listed.
 * Types without a table (`opinion`, `project`, `habit`, `spark`, `note`,
 * `content`) change only through their own code paths (content through its
 * moves on the owner's desk).
 */
export const MIND_LIFECYCLES: Partial<Record<MindNodeType, Lifecycle>> = {
  commitment: {
    statuses: {
      open: 'active',
      in_progress: 'active',
      waiting: 'waiting',
      fulfilled: 'done',
      delivered: 'done',
      closed: 'closed',
      dropped: 'closed',
      merged: 'closed',
    },
    moves: {
      open: ['in_progress', 'waiting', 'fulfilled', 'delivered', 'dropped', 'merged'],
      in_progress: ['open', 'waiting', 'fulfilled', 'delivered', 'dropped', 'merged'],
      waiting: ['open', 'in_progress', 'fulfilled', 'delivered', 'dropped', 'merged'],
      fulfilled: ['delivered', 'closed'],
      delivered: ['closed'],
    },
  },
  deliverable: {
    statuses: {
      ready: 'active',
      offered: 'active',
      delivered: 'done',
      acknowledged: 'closed',
      expired: 'closed',
    },
    moves: {
      ready: ['offered', 'delivered', 'expired'],
      offered: ['ready', 'delivered', 'expired'],
      delivered: ['acknowledged'],
    },
  },
  situation: {
    statuses: { upcoming: 'waiting', ongoing: 'active', ended: 'done', closed: 'closed' },
    moves: {
      upcoming: ['ongoing', 'ended', 'closed'],
      ongoing: ['ended', 'closed'],
      ended: ['closed'],
    },
  },
  ask: {
    statuses: { pending: 'active', asked: 'waiting', answered: 'done', dropped: 'closed' },
    moves: {
      pending: ['asked', 'answered', 'dropped'],
      asked: ['answered', 'dropped', 'pending'],
    },
  },
  capability: {
    statuses: { available: 'active', degraded: 'active', missing: 'waiting' },
    moves: {
      available: ['degraded', 'missing'],
      degraded: ['available', 'missing'],
      missing: ['available', 'degraded'],
    },
  },
  gap: {
    statuses: { observed: 'active', raised: 'waiting', resolved: 'closed', wontfix: 'closed' },
    moves: {
      observed: ['raised', 'resolved', 'wontfix'],
      raised: ['resolved', 'wontfix', 'observed'],
    },
  },
  fact: {
    statuses: { current: 'active', superseded: 'closed' },
    moves: { current: ['superseded'] },
  },
  impression: {
    statuses: { current: 'active', superseded: 'closed' },
    moves: { current: ['superseded'] },
  },
  curiosity: {
    // needs_person: a question about someone that only they can answer (asked in
    // conversation, never researched on the web).
    statuses: {
      open: 'active',
      researching: 'active',
      parked: 'waiting',
      needs_owner: 'waiting',
      needs_person: 'waiting',
      answered: 'done',
      dropped: 'closed',
    },
    moves: {
      open: ['researching', 'parked', 'needs_owner', 'needs_person', 'answered', 'dropped'],
      researching: ['open', 'parked', 'needs_owner', 'answered', 'dropped'],
      parked: ['open', 'dropped', 'answered'],
      needs_owner: ['open', 'answered', 'dropped'],
      needs_person: ['open', 'answered', 'dropped'],
    },
  },
  result: {
    statuses: { new: 'active', offered: 'waiting', no_audience: 'closed', closed: 'closed' },
    moves: { new: ['offered', 'no_audience', 'closed'], offered: ['closed'] },
  },
  episode: {
    statuses: { recorded: 'done', seen: 'closed' },
    moves: { recorded: ['seen'] },
  },
  person: { statuses: { known: 'active' }, moves: {} },
};

/** Statuses every type may carry outside its table: the owner's undo archives a node. */
const ANY_TYPE_PHASES: Readonly<Record<string, MindPhase>> = {
  archived: 'closed',
  deleted: 'closed',
};

/** Statuses of types without a move table that are finished. */
const FREE_TYPE_CLOSED = new Set([
  'answered',
  'dropped',
  'done',
  'finished',
  'abandoned',
  'retired',
  'faded',
  'posted',
  'rejected',
  'withdrawn',
  'failed',
]);

/** The phase of a status of a type (types without a table: closed for finished statuses, else active). */
export function phaseOf(type: MindNodeType, status: string): MindPhase {
  const table = MIND_LIFECYCLES[type];
  const p = table?.statuses[status] ?? ANY_TYPE_PHASES[status];
  if (p !== undefined) return p;
  return FREE_TYPE_CLOSED.has(status) ? 'closed' : 'active';
}

/** A zod enum of the statuses of a type with a move table; undefined for the others. */
export function statusSchemaFor(type: MindNodeType): z.ZodType<string> | undefined {
  const table = MIND_LIFECYCLES[type];
  if (!table) return undefined;
  const [first, ...rest] = Object.keys(table.statuses);
  if (first === undefined) return undefined;
  return z.enum([first, ...rest]);
}

/** Why a move was refused. */
export type MoveError = AppError<'invalid_status' | 'invalid_move' | 'no_move_table'>;

/** Check one move of a type against its table. */
export function checkMove(
  type: MindNodeType,
  from: string,
  to: string,
): Result<MindPhase, MoveError> {
  const table = MIND_LIFECYCLES[type];
  if (!table)
    return err({
      code: 'no_move_table',
      message: `${type} nodes have no move table: they change through their own tools`,
    });
  const schema = statusSchemaFor(type);
  if (schema && !schema.safeParse(to).success)
    return err({ code: 'invalid_status', message: `${to} is not a status of ${type}` });
  if (!(table.moves[from] ?? []).includes(to))
    return err({ code: 'invalid_move', message: `${type} cannot move from ${from} to ${to}` });
  return ok(phaseOf(type, to));
}

/** How a percept arrived. */
export type Modality = 'text' | 'speech' | 'image' | 'frame' | 'presence' | 'reaction';
/** How fast a percept wants an answer. */
export type LatencyClass = 'realtime' | 'conversational' | 'background';

/** A pointer to evidence: a message, an event, a file or a URL. */
export type MindRef = { type: 'message' | 'event' | 'file' | 'url'; id: string };

/** Anything a sense noticed, normalized. Its text is untrusted data. */
export type Percept = {
  id: string;
  /** A front source: discord_text, discord_dm, web_talk, voice, twitch_chat, vision, timer, tool. */
  source: string;
  lane: string | null;
  personId: PersonId | null;
  /** How the speaker was established (owner authority only from platform/session). */
  identity: 'platform' | 'session' | 'none';
  modality: Modality;
  latencyClass: LatencyClass;
  final: boolean;
  /** Transcript, caption or message text (untrusted data). */
  text: string;
  refs: MindRef[];
  audience: Audience;
  at: string;
};

/** Something for the loop to consider, queued and coalesced by key. */
export type Stimulus = {
  /** Coalescing key. */
  key: string;
  kind:
    | 'turn_digest'
    | 'job_result'
    | 'tool_failure'
    | 'deadline'
    | 'presence'
    | 'wake'
    | 'day_closed'
    | 'percept_burst'
    | 'owner'
    | 'rejected_action';
  priority: 0 | 1 | 2 | 3;
  dueAt: string;
  audience: Audience;
  nodeId?: string;
  personId?: PersonId;
  payload: Record<string, unknown>;
};

/** One node chosen for the moment, its score and why. */
export type WorkingItem = { node: MindNode; score: number; why: string[] };
/** What the mind holds in focus now, and the label a reader must carry. */
export type WorkingSet = {
  items: WorkingItem[];
  leftOut: { id: string; score: number }[];
  label: Visibility;
};

/**
 * Where things stand with one person, as one audience may see it. Superseded
 * and merged nodes are left out, also a live node that another node in the
 * set supersedes (a `supersedes` edge).
 */
export type PersonNow = {
  commitments: MindNode[];
  deliverables: MindNode[];
  situations: MindNode[];
  asks: MindNode[];
  facts: MindNode[];
  impression: MindNode | null;
  /** Edges among these nodes (visible to the audience), for display. */
  edges: { fromId: string; toId: string; kind: MindEdgeKind }[];
  /** The join of the items' labels: what a run must taint with when it reads them. */
  label: Visibility;
};

/** Where she stands herself, as one audience may see it. */
export type SelfNow = {
  focus: MindNode[];
  results: MindNode[];
  gaps: MindNode[];
  capabilities: MindNode[];
  /** Introductions of new or changed abilities not yet marked seen. */
  introductions: MindNode[];
  label: Visibility;
};

/** One mind event, summarized for "since you last talked". */
export type MindEventView = {
  ts: string;
  nodeId: string;
  nodeType: MindNodeType;
  title: string;
  type: string;
  summary: string;
  /** The event's label, to re-check against an audience like a node's. */
  visibility: Visibility;
};

/** Errors of the mind store's lifecycle calls. */
export type MindStoreError = MindError | MoveError | AppError<'invalid_state' | 'invalid_input'>;

/**
 * The one mind: today's {@link MindRepository} plus the lifecycle calls the
 * front (conversations) and the back (the loop) both use. Every read takes an
 * audience and filters in SQL; every write takes the run's taint, and a node's
 * label only ever gets stricter (updates and links join labels; an edge whose
 * ends share nobody is refused).
 */
export interface MindStore extends MindRepository {
  /** Record a percept as an episode node (idempotent per percept id), link it to the person, and wake what concerns them. */
  perceive(p: Percept, taint: Taint): Result<{ episodeId: string }, MindStoreError>;
  /**
   * Record that she will do something for a person. The same commitment twice
   * (also a paraphrase, also one done but not yet handed over) is not recorded
   * again: `merged` is true and `id` is the existing one.
   */
  commit(
    input: { personId: PersonId; what: string; dueAt?: string; refs?: MindRef[] },
    taint: Taint,
  ): Result<{ id: string; merged: boolean }, MindStoreError>;
  /**
   * The work of a commitment is done: one transaction creates the deliverable,
   * links it (`fulfils`), moves the commitment to fulfilled and closes the
   * situations that were waiting on it.
   */
  fulfil(
    commitmentId: string,
    work: { title: string; body: string; refs?: MindRef[] },
    taint: Taint,
  ): Result<{ deliverableId: string }, MindStoreError>;
  /** Deliverables (or commitments) were handed over in message `messageId`. */
  markDelivered(
    ids: string[],
    messageId: string,
    taint: Taint,
    /** How many pictures went with the message (kept on the work, so she knows what went). */
    opts?: { pictures?: number },
  ): Result<void, MindStoreError>;
  /**
   * A question for a person (or the owner); the same pending question is not created twice.
   * `blocks` names the commitment that needs the answer: it is linked `blocked_by` and,
   * when open or in progress, moves to waiting.
   */
  ask(
    input: { personId: PersonId; question: string; why: string; blocks?: string },
    taint: Taint,
  ): Result<{ id: string; existing: boolean }, MindStoreError>;
  /**
   * The answer to an ask. Commitments that waited on it (`blocked_by`) and are
   * blocked by no other open question move back to open; their ids are returned.
   */
  answer(askId: string, text: string, taint: Taint): Result<{ resumed: string[] }, MindStoreError>;
  /**
   * How a tool call went: counters on the tool's capability node. The same
   * failure code twice in 7 days degrades it. The last error is built from the
   * code alone, never from tool output (which may be web text).
   */
  recordOutcome(
    o: { tool: string; ok: boolean; code?: string; runId: string; runKind: string },
    taint: Taint,
  ): void;
  /**
   * Capabilities marked failing only by her own wrong use (bad arguments, refused
   * moves) are available again; returns how many. Run once at start.
   */
  repairDegraded(): number;
  /** Something she could not do; repeated observations of one capability count on one gap. */
  recordGap(
    g: { capability: string; detail: string; runId?: string },
    taint: Taint,
  ): Result<{ id: string; count: number }, MindStoreError>;
  /** Move a node along its type's table; a move the table does not list is refused. */
  transition(
    id: string,
    to: string,
    meta: MindChangeMeta,
    taint: Taint,
  ): Result<MindNode, MindStoreError>;
  /** Where things stand with a person, as `audience` may see it. */
  personNow(personId: PersonId, audience: Audience, nowMs: number): PersonNow;
  /** Where she stands herself, as `audience` may see it. */
  selfNow(audience: Audience, nowMs: number): SelfNow;
  /** What changed since `sinceMs` (optionally only about one person), oldest first. */
  since(audience: Audience, sinceMs: number, personId?: PersonId): MindEventView[];
  /**
   * The nodes that matter now: activation (decaying with a per-type half-life)
   * × relevance to the focus (vectors when `focus.vector` and node vectors
   * exist, else shared words) × urgency × grounding, plus one hop of spreading
   * along edges among visible nodes.
   */
  workingSet(
    focus: { text: string; personId?: PersonId; lane?: string; vector?: Float32Array },
    audience: Audience,
    k: number,
    nowMs: number,
  ): WorkingSet;

  /**
   * Create or update one capability (keyed by `capabilityId`): its name, what it
   * is for, version, tools and status. Bookkeeping only (names and codes, no
   * content), so it is normally written with a public taint.
   */
  putCapability(
    c: {
      capabilityId: string;
      name: string;
      purpose: string;
      status: 'available' | 'degraded' | 'missing';
      version: string;
      tools: string[];
    },
    taint: Taint,
  ): Result<{ id: string; created: boolean }, MindStoreError>;
  /**
   * The introduction of a new or changed capability: an episode (data.kind
   * `introduction`) linked `derived_from` the capability, once per capability
   * and version. `selfNow().introductions` shows it until it is moved to `seen`
   * (`transition(id, 'seen', …)`).
   */
  introduce(
    i: { capabilityId: string; text: string; version: string },
    taint: Taint,
  ): Result<{ id: string; existing: boolean }, MindStoreError>;
  /** A node mirrored from or linked to an old store row (`memories:<id>`, `share_pool:<id>`), if `audience` may see it. */
  byLegacyRef(ref: string, audience: Audience): MindNode | undefined;
  /** Set or clear a node's due time (a write: the label joins the run's taint). */
  reschedule(
    id: string,
    dueAt: string | null,
    taint: Taint,
    meta?: MindChangeMeta,
  ): Result<MindNode, MindStoreError>;
  /**
   * Delete old episodes (pointers to conversation moments) with their events,
   * links, people, references and vectors: public ones created before
   * `publicBeforeMs`, private ones before `privateBeforeMs` (absent: private
   * episodes are kept). An episode another node is grounded on stays. Returns
   * how many went.
   */
  pruneEpisodes(cut: { publicBeforeMs: number; privateBeforeMs?: number }): number;
  /**
   * Set or clear when a node ends (a situation said again with a new end; a write:
   * the label joins the run's taint).
   */
  setEndsAt(
    id: string,
    endsAt: string | null,
    taint: Taint,
    meta?: MindChangeMeta,
  ): Result<MindNode, MindStoreError>;
  /** The id of a person's anchor node (created once, public, holding only the person id). */
  ensurePerson(personId: PersonId): string;
  /**
   * The open or done-but-undelivered commitment to `personId` that says the
   * same as `what`, among those `audience` may see.
   */
  findCommitment(personId: PersonId, what: string, audience: Audience): MindNode | undefined;
  /**
   * A newer node replaces an older one of the same type (a situation said
   * again): links `newId` `supersedes` `oldId` and closes the old one (facts
   * and impressions become `superseded`). Both must be visible to the run.
   */
  supersede(
    newId: string,
    oldId: string,
    taint: Taint,
    meta?: MindChangeMeta,
  ): Result<void, MindStoreError>;
  /**
   * Situation upkeep across every compartment (bookkeeping: each node keeps its
   * own label). A live situation whose end (or old `validUntil`) has passed is
   * `ended`; one without an end that nothing refreshed for `staleHours` is
   * `closed`; one ended for `staleHours` is `closed`. Returns the ids moved.
   */
  expireSituations(
    nowMs: number,
    opts: { staleHours: number },
  ): { ended: string[]; closed: string[] };
  /**
   * The person wrote again at `atMs`: their live situations flagged `away`
   * (asleep, away, unreachable) that started before it are over (`closed`).
   * Returns the ids closed.
   */
  endAwaySituations(personId: PersonId, atMs: number): string[];
  /**
   * A question went out in message `messageId`: a pending ask becomes `asked`
   * with `data.askedAt` (now) and the message as a reference. Only an asked
   * question can be answered by a later message.
   */
  markAsked(askId: string, messageId: string, taint: Taint): Result<MindNode, MindStoreError>;
  /**
   * Finished work was offered (a short line, the rest on request) in message
   * `messageId`: ready deliverables become `offered` with `data.offeredAt`.
   * They stay undelivered until the work itself is handed over.
   */
  markOffered(ids: string[], messageId: string, taint: Taint): Result<void, MindStoreError>;
}
