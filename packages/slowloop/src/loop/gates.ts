import type { Config, PersonId } from '@yuki/kernel';
import {
  canSee,
  joinTaint,
  privateTo,
  sameMeaning,
  type Audience,
  type MindNode,
} from '@yuki/memory';
import type { MindAction, MindActionKind } from './actions.js';
import { offered, undelivered, type LoopMind } from './mind-port.js';

/** Why code turned an action down (codes only: they go to the logs and back to her). */
export type GateCode =
  | 'invalid_action'
  | 'unknown_node'
  | 'wrong_compartment'
  | 'wrong_type'
  | 'already_delivered'
  | 'no_content'
  | 'unknown_media'
  | 'already_offered'
  | 'already_asked'
  | 'already_unanswered'
  | 'away_unanswered'
  | 'stale_commitment'
  | 'repeated_refusal'
  | 'closed'
  | 'not_open'
  | 'outreach_disabled'
  | 'quiet_hours'
  | 'activity_running'
  | 'conversation_active'
  | 'budget'
  | 'muted_by_owner'
  | 'slowed_by_owner'
  | 'no_executor'
  | 'no_web_slot'
  | 'failed';

/** A gate's verdict; an accepted action may have been rewritten (a reach-out that became a delivery). */
export type GateVerdict =
  | { ok: true; action: MindAction; note?: 'deliver_preferred' | 'wake_clamped' }
  | { ok: false; code: GateCode; retryAtMs?: number; detail?: string };

/** What the gates read (all injected: time, quiet hours, the person's state, the budget). */
export type GateContext = {
  nowMs: number;
  /** The step's compartment: an action may name only nodes visible in it. */
  audience: Audience;
  mind: Pick<LoopMind, 'get' | 'personNow'>;
  ownerId: PersonId;
  /** The end of quiet hours when it is quiet now, else undefined. */
  quietUntil: (nowMs: number) => number | undefined;
  /** The end of something the person is doing now (a situation), if any. */
  busyUntil: (person: PersonId, nowMs: number) => number | undefined;
  /** When the person's conversation with her stops counting as active, if it is active now. */
  conversationUntil: (person: PersonId, nowMs: number) => number | undefined;
  /** Whether the person accepts self-initiated messages at all. */
  outreachAllowed: (person: PersonId) => boolean;
  /** The budget guard stopped background spending. */
  budgetStopped: () => boolean;
  /**
   * When the next web run may start, if the web is taken now (one run a clock hour and
   * a daily cap); undefined when it is free or not tracked. Infinity: none in sight.
   */
  webNextMs?: (nowMs: number) => number | undefined;
  /**
   * A picture of her workspace media folder by path, as the audience may see it (with what it
   * shows); absent: no picture can go with a delivery.
   */
  media?: (path: string, audience: Audience) => { shows: string | null } | undefined;
  /** The owner's per-kind settings. */
  kinds: Config['loop']['kinds'];
  /** When an action of this kind was last accepted. */
  lastAccepted: (kind: MindActionKind) => number | undefined;
  wake: { minMinutes: number; maxMinutes: number };
  /**
   * Her messages to the person she wrote first that they have not answered yet,
   * with the node ids each was about. A new message about one of them is refused.
   */
  unanswered?: (person: PersonId) => readonly { ids: readonly string[] }[];
  /** The person is asleep or away now (quiet hours, or an away situation since they last wrote). */
  away?: (person: PersonId, nowMs: number) => boolean;
  /**
   * A commitment not promised or confirmed again for this long is stale: it is
   * not worked on silently (absent: never stale).
   */
  staleCommitmentMs?: number;
};

/**
 * When a commitment was last promised or confirmed: the later of its creation
 * and `data.confirmedAt` (promised again, or an answer it waited for came).
 */
export function commitmentFreshMs(n: MindNode): number {
  const created = Date.parse(n.createdAt);
  const confirmed =
    typeof n.data.confirmedAt === 'string' ? Date.parse(n.data.confirmedAt) : Number.NaN;
  return Math.max(
    Number.isFinite(created) ? created : 0,
    Number.isFinite(confirmed) ? confirmed : 0,
  );
}

const NODE_TYPES: Partial<Record<MindActionKind, readonly string[]>> = {
  research: ['curiosity'],
  commitment_step: ['commitment'],
  project_step: ['project'],
  // An episode only when it is a post from X: working on it drafts a reply for the owner.
  content_step: ['content', 'episode'],
  habit: ['habit'],
};

const HOUR = 3_600_000;

/** Letters and digits only, lower case: "A sketch!" and "a sketch" say the same. */
const bare = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Whether a deliverable is something she kept to share with the person (an item of the share
 * pool: a find and why it made her think of them), not work someone asked for. Its sentence
 * is the content itself.
 */
export function keptToShare(n: MindNode): boolean {
  return (n.data.from === 'legacy' || n.data.from === 'migrated') && typeof n.data.why === 'string';
}

/**
 * Whether finished work holds nothing beyond its title: no body of its own (empty, the title
 * again, or a shorter restatement of it) and no link. Such a node names work, it is not the
 * work; handing it over would say something was made that was not.
 */
export function onlyTitle(n: MindNode): boolean {
  if (keptToShare(n)) return false;
  if (typeof n.data.url === 'string' && n.data.url.trim() !== '') return false;
  const body = bare(n.body);
  const title = bare(n.title);
  return body === '' || body === title || (body.length <= title.length && title.includes(body));
}

/** Clamp a wake to the configured range. */
export function clampWake(minutes: number, min: number, max: number): number {
  if (!Number.isFinite(minutes)) return max;
  return Math.min(max, Math.max(min, Math.round(minutes)));
}

/**
 * Check one action against the safety and courtesy gates. Order: the
 * owner's setting for the kind, the action's own validity (nodes exist and
 * are visible in the step's compartment and to the recipient), then timing
 * (quiet hours, a running activity, an active conversation) and the budget.
 * A reach-out for someone with finished work waiting becomes a delivery.
 */
export function gateAction(action: MindAction, ctx: GateContext): GateVerdict {
  const setting = ctx.kinds[action.kind];
  if (setting?.mode === 'muted') return { ok: false, code: 'muted_by_owner' };
  if (setting?.mode === 'slow' && setting.min_gap_minutes > 0) {
    const last = ctx.lastAccepted(action.kind);
    const next = last === undefined ? undefined : last + setting.min_gap_minutes * 60_000;
    if (next !== undefined && next > ctx.nowMs)
      return { ok: false, code: 'slowed_by_owner', retryAtMs: next };
  }
  const visible = (id: string, ...audiences: Audience[]): MindNode | undefined => {
    const n = ctx.mind.get(id, ctx.audience);
    if (!n) return undefined;
    return audiences.every((a) => ctx.mind.get(id, a) !== undefined) ? n : undefined;
  };
  /** Finished work for the person, already handed over, that says the same (work given twice). */
  const deliveredLike = (n: MindNode, person: PersonId): MindNode | undefined =>
    ctx.mind
      .personNow(person, privateTo(person), ctx.nowMs)
      .deliverables.find(
        (d) =>
          d.id !== n.id &&
          !undelivered(d) &&
          (d.status === 'delivered' || (d.deliveredAt ?? null) !== null) &&
          sameMeaning(d.title, n.title),
      );
  /**
   * The outreach brake: never a second message about what an unanswered one was
   * about, and while they sleep or are away, no new message at all on top of an
   * unanswered one (one stands; they answer when they are back).
   */
  const brake = (person: PersonId, ids: readonly string[]): GateVerdict | undefined => {
    const open = ctx.unanswered?.(person) ?? [];
    if (open.length === 0) return undefined;
    const same = ids.find((id) => open.some((o) => o.ids.includes(id)));
    if (same !== undefined) return { ok: false, code: 'already_unanswered', detail: same };
    if (ctx.away?.(person, ctx.nowMs) === true)
      return { ok: false, code: 'away_unanswered', detail: person };
    return undefined;
  };
  /**
   * Whether a message to them may go now. Work they asked for (`handover`) passes their
   * activity and a conversation in progress: it is a message they read when they like, and
   * held back it bounced for hours while she kept retrying.
   */
  const outbound = (person: PersonId, handover = false): GateVerdict | undefined => {
    if (!ctx.outreachAllowed(person)) return { ok: false, code: 'outreach_disabled' };
    const quiet = ctx.quietUntil(ctx.nowMs);
    if (quiet !== undefined) return { ok: false, code: 'quiet_hours', retryAtMs: quiet };
    if (ctx.budgetStopped()) return { ok: false, code: 'budget', retryAtMs: ctx.nowMs + HOUR };
    if (handover) return undefined;
    const busy = ctx.busyUntil(person, ctx.nowMs);
    if (busy !== undefined && busy > ctx.nowMs)
      return { ok: false, code: 'activity_running', retryAtMs: busy };
    const talking = ctx.conversationUntil(person, ctx.nowMs);
    if (talking !== undefined && talking > ctx.nowMs)
      return { ok: false, code: 'conversation_active', retryAtMs: talking };
    if (ctx.budgetStopped()) return { ok: false, code: 'budget', retryAtMs: ctx.nowMs + HOUR };
    return undefined;
  };

  switch (action.kind) {
    case 'rest':
      return { ok: true, action };
    case 'wake_at': {
      const minutes = clampWake(action.minutes, ctx.wake.minMinutes, ctx.wake.maxMinutes);
      return minutes === action.minutes
        ? { ok: true, action }
        : { ok: true, action: { ...action, minutes }, note: 'wake_clamped' };
    }
    case 'deliver': {
      const recipient = privateTo(action.personId);
      for (const id of action.nodeIds) {
        const n = visible(id, recipient);
        if (!n) return { ok: false, code: 'unknown_node', detail: id };
        if (n.type !== 'deliverable') return { ok: false, code: 'wrong_type', detail: id };
        // Told about already: it waits for them to want it (given in a conversation then).
        if (offered(n)) return { ok: false, code: 'already_offered', detail: id };
        if (!undelivered(n) || deliveredLike(n, action.personId) !== undefined)
          return { ok: false, code: 'already_delivered', detail: id };
      }
      const look = ctx.media;
      for (const path of action.media ?? []) {
        // A picture goes only when it is hers and the person may see what it was made from.
        if (look?.(path, recipient) === undefined || look(path, ctx.audience) === undefined)
          return { ok: false, code: 'unknown_media', detail: path };
      }
      // Only a title and nothing to show for it (no picture either): nothing to hand over.
      if ((action.media ?? []).length === 0) {
        for (const id of action.nodeIds) {
          const n = visible(id, recipient);
          if (n && onlyTitle(n))
            return {
              ok: false,
              code: 'no_content',
              detail: `${id}: only a title; make the work first or let it go`,
            };
        }
      }
      return (
        outbound(action.personId, true) ??
        brake(action.personId, action.nodeIds) ?? { ok: true, action }
      );
    }
    case 'reach_out': {
      // A step may write only to someone its own compartment may reach: what it
      // saw is either public or already shared with that person.
      const recipient = privateTo(action.personId);
      if (!canSee(ctx.audience, recipient) || !joinTaint(ctx.audience, recipient).ok)
        return { ok: false, code: 'wrong_compartment', detail: action.personId };
      for (const id of action.about ?? []) {
        if (!visible(id, recipient)) return { ok: false, code: 'unknown_node', detail: id };
      }
      const blocked = outbound(action.personId) ?? brake(action.personId, action.about ?? []);
      if (blocked) return blocked;
      // Finished work waiting for them always wins over a plain check-in (never work
      // already offered, already handed over, or in a message still unanswered).
      const pending = new Set((ctx.unanswered?.(action.personId) ?? []).flatMap((u) => u.ids));
      const ready = ctx.mind
        .personNow(action.personId, privateTo(action.personId), ctx.nowMs)
        .deliverables.filter(
          (n) =>
            undelivered(n) &&
            !offered(n) &&
            !pending.has(n.id) &&
            !onlyTitle(n) &&
            deliveredLike(n, action.personId) === undefined,
        )
        .map((n) => n.id);
      return ready.length > 0
        ? {
            ok: true,
            action: { kind: 'deliver', personId: action.personId, nodeIds: ready.slice(0, 5) },
            note: 'deliver_preferred',
          }
        : { ok: true, action };
    }
    case 'ask_owner': {
      const n = visible(action.askId, privateTo(ctx.ownerId));
      if (!n) return { ok: false, code: 'unknown_node', detail: action.askId };
      if (n.type !== 'ask') return { ok: false, code: 'wrong_type', detail: action.askId };
      // A question already asked is not asked again; an answered one is closed.
      if (n.status === 'asked') return { ok: false, code: 'already_asked', detail: n.id };
      if (n.status !== 'pending') return { ok: false, code: 'closed', detail: n.id };
      return outbound(ctx.ownerId) ?? brake(ctx.ownerId, [n.id]) ?? { ok: true, action };
    }
    case 'research':
    case 'commitment_step':
    case 'project_step':
    case 'content_step':
    case 'habit': {
      const n = visible(action.nodeId);
      if (!n) return { ok: false, code: 'unknown_node', detail: action.nodeId };
      const types = NODE_TYPES[action.kind] ?? [];
      if (!types.includes(n.type)) return { ok: false, code: 'wrong_type', detail: n.id };
      if (action.kind === 'content_step' && n.type === 'episode' && n.data.source !== 'x')
        return { ok: false, code: 'wrong_type', detail: n.id };
      // Work on a promise that is done (or gone) is not started again.
      if (
        action.kind === 'commitment_step' &&
        !['open', 'in_progress', 'waiting'].includes(n.status)
      )
        return { ok: false, code: 'not_open', detail: n.id };
      // An old promise nobody confirmed lately (reopened by hand, say) is not worked on
      // silently: the loop asks the owner whether it is still wanted.
      if (
        action.kind === 'commitment_step' &&
        ctx.staleCommitmentMs !== undefined &&
        ctx.nowMs - commitmentFreshMs(n) > ctx.staleCommitmentMs
      )
        return { ok: false, code: 'stale_commitment', detail: n.id };
      if (ctx.budgetStopped()) return { ok: false, code: 'budget', retryAtMs: ctx.nowMs + HOUR };
      // Research reads the web: refused up front, with the time it opens again, while this
      // hour's run is taken (her last research just ran), so it is not mistaken for a broken web.
      if (action.kind === 'research') {
        const next = ctx.webNextMs?.(ctx.nowMs);
        if (next !== undefined)
          return {
            ok: false,
            code: 'no_web_slot',
            retryAtMs: next,
            detail: "this hour's web runs are used; the web itself works",
          };
      }
      return { ok: true, action };
    }
    case 'draw':
    case 'write': {
      if (action.nodeId !== undefined && !visible(action.nodeId))
        return { ok: false, code: 'unknown_node', detail: action.nodeId };
      if (ctx.budgetStopped()) return { ok: false, code: 'budget', retryAtMs: ctx.nowMs + HOUR };
      return { ok: true, action };
    }
  }
}
