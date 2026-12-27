import { err, ok, type PersonId, type Result } from '@yuki/kernel';
import { canSee, joinTaint, privateTo, type Audience, type MindNode } from '@yuki/memory';
import type { MindAction } from './actions.js';
import type { LoopMind } from './mind-port.js';

/** An outgoing reach-out as code builds it: a reason written by code and the label it carries. */
export type ReachOutRequest = {
  personId: PersonId;
  /** Written by code from node kinds, ids and titles the recipient may see; never the model's text. */
  reason: string;
  /** The join of the step's compartment and the recipient's: the request never carries more. */
  label: Audience;
  /** The nodes it is about (visible to the recipient and to the step). */
  nodeIds: string[];
};

/**
 * Build the message request of an accepted reach-out. The step's own text
 * (`reason`) stays in the step log: it was written over everything the
 * step's compartment holds, so it may name things the recipient must not
 * see. What goes out names only nodes both the step and the recipient may
 * see, by kind and title. Refuses (`wrong_compartment`) when the step's
 * compartment cannot reach the person or the labels share nobody.
 */
export function reachOutRequest(
  action: Extract<MindAction, { kind: 'reach_out' }>,
  stepAudience: Audience,
  mind: Pick<LoopMind, 'get'>,
): Result<ReachOutRequest, 'wrong_compartment'> {
  const recipient = privateTo(action.personId);
  if (!canSee(stepAudience, recipient)) return err('wrong_compartment');
  const label = joinTaint(stepAudience, recipient);
  if (!label.ok) return err('wrong_compartment');
  const nodes: MindNode[] = [];
  for (const id of action.about ?? []) {
    const n = mind.get(id, stepAudience);
    if (n && mind.get(id, label.value) !== undefined) nodes.push(n);
  }
  const reason =
    nodes.length === 0
      ? 'you want to write to them first: a short check-in'
      : `you want to write to them first about: ${nodes
          .map((n) => `${n.type} [${n.id}] ${n.title.slice(0, 120)}`)
          .join('; ')
          .slice(0, 600)}`;
  return ok({
    personId: action.personId,
    reason,
    label: label.value,
    nodeIds: nodes.map((n) => n.id),
  });
}
