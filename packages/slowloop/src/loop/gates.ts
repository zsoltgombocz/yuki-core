import type { Config, PersonId } from '@yuki/kernel';
import { canSee, joinTaint, privateTo, type Audience, type MindNode } from '@yuki/memory';
import type { MindAction, MindActionKind } from './actions.js';
import { undelivered, type LoopMind } from './mind-port.js';

/** Why code turned an action down (codes only: they go to the logs and back to her). */
export type GateCode =
  | 'invalid_action'
  | 'unknown_node'
  | 'wrong_compartment'
  | 'wrong_type'
  | 'already_delivered'
  | 'already_asked'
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
  /** The owner's per-kind settings. */
  kinds: Config['loop']['kinds'];
  /** When an action of this kind was last accepted. */
  lastAccepted: (kind: MindActionKind) => number | undefined;
  wake: { minMinutes: number; maxMinutes: number };
};

const NODE_TYPES: Partial<Record<MindActionKind, readonly string[]>> = {
  research: ['curiosity'],
  commitment_step: ['commitment'],
  project_step: ['project'],
  // An episode only when it is a post from X: working on it drafts a reply for the owner.
  content_step: ['content', 'episode'],
  habit: ['habit'],
};

const HOUR = 3_600_000;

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
  const outbound = (person: PersonId): GateVerdict | undefined => {
    if (!ctx.outreachAllowed(person)) return { ok: false, code: 'outreach_disabled' };
    const quiet = ctx.quietUntil(ctx.nowMs);
    if (quiet !== undefined) return { ok: false, code: 'quiet_hours', retryAtMs: quiet };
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
        if (!undelivered(n)) return { ok: false, code: 'already_delivered', detail: id };
      }
      return outbound(action.personId) ?? { ok: true, action };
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
      const blocked = outbound(action.personId);
      if (blocked) return blocked;
      // Finished work waiting for them always wins over a plain check-in.
      const ready = ctx.mind
        .personNow(action.personId, privateTo(action.personId), ctx.nowMs)
        .deliverables.filter(undelivered)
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
      return outbound(ctx.ownerId) ?? { ok: true, action };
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
      if (ctx.budgetStopped()) return { ok: false, code: 'budget', retryAtMs: ctx.nowMs + HOUR };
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
