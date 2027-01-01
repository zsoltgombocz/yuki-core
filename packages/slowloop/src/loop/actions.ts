import { MIND_ACTION_KINDS, type PersonId } from '@yuki/kernel';
import { z } from 'zod';

/** An action kind of the loop. */
export type MindActionKind = (typeof MIND_ACTION_KINDS)[number];

/**
 * What one step may decide, keyed by node id. Code checks every action
 * against the gates before it runs; a rejected one comes back as a
 * `rejected_action` stimulus with its reason.
 */
export type MindAction =
  /** `media`: pictures she made that go with it (workspace paths, `media/<file>`). */
  | { kind: 'deliver'; personId: PersonId; nodeIds: string[]; media?: string[] }
  /**
   * `reason` is the model's own note: it stays in the step log and never
   * leaves; the message request carries a reason code writes from `about`.
   */
  | { kind: 'reach_out'; personId: PersonId; reason: string; about?: string[] }
  | { kind: 'ask_owner'; askId: string }
  | { kind: 'research'; nodeId: string }
  | { kind: 'commitment_step' | 'project_step' | 'content_step' | 'habit'; nodeId: string }
  | { kind: 'draw' | 'write'; nodeId?: string; brief: string }
  | { kind: 'rest' }
  | {
      kind: 'wake_at';
      minutes: number;
      why: string;
      /** Move a wake already set sooner to this later time (otherwise the sooner one stays). */
      replace?: boolean;
    };

const id = z.string().min(1).max(80);

/** The zod form of {@link MindAction} (the model's structured output). */
export const mindActionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('deliver'),
    personId: id,
    nodeIds: z.array(id).min(1).max(5),
    media: z
      .array(z.string().regex(/^media\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/))
      .max(4)
      .optional(),
  }),
  z.object({
    kind: z.literal('reach_out'),
    personId: id,
    reason: z.string().min(1).max(400),
    about: z.array(id).max(5).optional(),
  }),
  z.object({ kind: z.literal('ask_owner'), askId: id }),
  z.object({ kind: z.literal('research'), nodeId: id }),
  z.object({ kind: z.literal('commitment_step'), nodeId: id }),
  z.object({ kind: z.literal('project_step'), nodeId: id }),
  z.object({ kind: z.literal('content_step'), nodeId: id }),
  z.object({ kind: z.literal('habit'), nodeId: id }),
  z.object({ kind: z.literal('draw'), nodeId: id.optional(), brief: z.string().min(1).max(600) }),
  z.object({ kind: z.literal('write'), nodeId: id.optional(), brief: z.string().min(1).max(600) }),
  z.object({ kind: z.literal('rest') }),
  z.object({
    kind: z.literal('wake_at'),
    minutes: z.number(),
    why: z.string().max(200),
    replace: z.boolean().optional(),
  }),
]);

/** One step's structured output: an optional thought and up to six actions. */
export const stepOutputSchema = z.object({
  thought: z.string().max(600).optional(),
  actions: z.array(z.unknown()).max(6),
});

/** The kinds as a list (for the prompt). */
export const ACTION_KINDS: readonly MindActionKind[] = MIND_ACTION_KINDS;

/** The node ids an action names (for logs and visibility checks). */
export function actionNodeIds(a: MindAction): string[] {
  switch (a.kind) {
    case 'deliver':
      return a.nodeIds;
    case 'ask_owner':
      return [a.askId];
    case 'research':
    case 'commitment_step':
    case 'project_step':
    case 'content_step':
    case 'habit':
      return [a.nodeId];
    case 'draw':
    case 'write':
      return a.nodeId !== undefined ? [a.nodeId] : [];
    case 'reach_out':
      return a.about ?? [];
    case 'rest':
    case 'wake_at':
      return [];
  }
}
