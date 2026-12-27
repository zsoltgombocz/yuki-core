import type { Stimulus } from '@yuki/memory';
import { z } from 'zod';

export type { Stimulus } from '@yuki/memory';

/** What woke the loop. */
export const STIMULUS_KINDS = [
  'turn_digest',
  'job_result',
  'tool_failure',
  'deadline',
  'presence',
  'wake',
  'day_closed',
  'percept_burst',
  'owner',
  'rejected_action',
] as const satisfies readonly Stimulus['kind'][];
/** A stimulus kind. */
export type StimulusKind = Stimulus['kind'];

/** P0 (most urgent) to P3 (whenever). */
export type StimulusPriority = Stimulus['priority'];

/** A stimulus as it waits in the queue. */
export type QueuedStimulus = Stimulus & {
  id: string;
  /** How many stimuli coalesced into this one. */
  count: number;
  /** Rejected actions chained from one another (0: a fresh stimulus). */
  depth: number;
  enqueuedAt: string;
  /** Set while the loop handles it (removed only after); cleared on load after a crash. */
  takenAt?: string;
};

const visibilitySchema = z.union([
  z.object({ kind: z.literal('public') }),
  z.object({ kind: z.literal('private'), audience: z.array(z.string()).min(1) }),
]);

/** The stored form (validated when the queue is loaded after a restart). */
export const queuedStimulusSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  kind: z.enum(STIMULUS_KINDS),
  priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  dueAt: z.string().min(1),
  audience: visibilitySchema,
  nodeId: z.string().optional(),
  personId: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
  count: z.number().int().positive(),
  depth: z.number().int().nonnegative(),
  enqueuedAt: z.string().min(1),
  takenAt: z.string().optional(),
});
