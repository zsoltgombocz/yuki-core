import type { MindNode, MindStore } from '@yuki/memory';

/**
 * The part of the mind store the loop uses. Every read takes an audience;
 * every write the run's taint. (`createNode` records a situation from a
 * conversation digest, with its end; `supersede` replaces a situation said
 * again; `expireSituations` / `endAwaySituations` close what is over;
 * `markAsked` / `markOffered` record what went out; `ask` puts a stale
 * promise to the owner.)
 */
export type LoopMind = Pick<
  MindStore,
  | 'get'
  | 'workingSet'
  | 'personNow'
  | 'selfNow'
  | 'markDelivered'
  | 'commit'
  | 'createNode'
  | 'transition'
  | 'answer'
  | 'setEndsAt'
  | 'link'
  | 'supersede'
  | 'expireSituations'
  | 'endAwaySituations'
  | 'markAsked'
  | 'markOffered'
  | 'ask'
>;

/** Whether a node is finished work not yet handed over. */
export function undelivered(n: MindNode): boolean {
  return (
    n.type === 'deliverable' &&
    (n.deliveredAt === undefined || n.deliveredAt === null) &&
    (n.status === 'ready' || n.status === 'offered')
  );
}

/** Whether finished work was offered (told about in a short line) and waits for them to want it. */
export function offered(n: MindNode): boolean {
  return undelivered(n) && n.status === 'offered';
}

/** Whether a situation is going on now (started, not ended), with its end. */
export function ongoingUntil(n: MindNode, nowMs: number): number | undefined {
  if (n.type !== 'situation' || (n.status !== 'ongoing' && n.status !== 'upcoming'))
    return undefined;
  const end = n.endsAt !== undefined && n.endsAt !== null ? Date.parse(n.endsAt) : NaN;
  if (!Number.isFinite(end) || end <= nowMs) return undefined;
  return n.status === 'ongoing' ? end : undefined;
}
