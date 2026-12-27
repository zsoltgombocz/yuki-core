import type { z } from 'zod';
import {
  askAnswerParamsSchema,
  capabilityDecideParamsSchema,
  mindTransitionParamsSchema,
  modeSetParamsSchema,
  type AskAnswerParams,
  type CapabilityDecideParams,
  type MindTransitionParams,
  type ModeSetParams,
} from './mind2-contracts.js';

/** The owner's admin actions on the one mind. */
export const MIND_ADMIN_ACTIONS = [
  'mind_transition',
  'capability_decide',
  'ask_answer',
  'mode_set',
] as const;
/** One of {@link MIND_ADMIN_ACTIONS}. */
export type MindAdminAction = (typeof MIND_ADMIN_ACTIONS)[number];

const SCHEMAS: Record<MindAdminAction, z.ZodType> = {
  mind_transition: mindTransitionParamsSchema,
  capability_decide: capabilityDecideParamsSchema,
  ask_answer: askAnswerParamsSchema,
  mode_set: modeSetParamsSchema,
};

/** Why a port refused an action. */
export type MindAdminRefusal = {
  code: 'not_found' | 'stale' | 'invalid_transition' | 'not_allowed' | 'failed';
  message: string;
};

/** A port's answer: done (with a short code-written line) or refused. */
export type MindAdminPortResult =
  { ok: true; message: string } | { ok: false; error: MindAdminRefusal };

/**
 * What the actions call. The mind store implements the first three (as the owner: the
 * owner's taint, `origin: owner`), the daemon's control the last. Absent ports answer
 * `not_supported`.
 */
export type MindAdminPorts = {
  transition?: (p: MindTransitionParams) => MindAdminPortResult;
  decideCapability?: (p: CapabilityDecideParams) => MindAdminPortResult;
  answerAsk?: (p: AskAnswerParams) => MindAdminPortResult;
  setMode?: (p: ModeSetParams) => MindAdminPortResult;
};

/** The outcome of one action, in the admin result's terms. */
export type MindAdminOutcome = {
  status: 'applied' | 'refused' | 'failed';
  code:
    | 'ok'
    | 'invalid_request'
    | 'unknown_action'
    | 'not_supported'
    | 'not_found'
    | 'stale'
    | 'invalid_transition'
    | 'not_allowed'
    | 'mind_failed';
  message: string;
};

/** Whether an admin action is one of the mind's. */
export const isMindAdminAction = (action: string): action is MindAdminAction =>
  (MIND_ADMIN_ACTIONS as readonly string[]).includes(action);

/**
 * Validate and run one of the owner's mind actions. The params are checked with the
 * published schemas before any port is called; a port's refusal becomes a refused
 * result with its code, a thrown error a failed one (never its message: it may carry
 * stored text).
 */
export function applyMindAdminAction(
  ports: MindAdminPorts,
  action: string,
  params: unknown,
): MindAdminOutcome {
  if (!isMindAdminAction(action))
    return { status: 'refused', code: 'unknown_action', message: 'unknown action' };
  const parsed = SCHEMAS[action].safeParse(params);
  if (!parsed.success)
    return { status: 'refused', code: 'invalid_request', message: `params do not match ${action}` };
  let port: ((p: never) => MindAdminPortResult) | undefined;
  switch (action) {
    case 'mind_transition':
      port = ports.transition;
      break;
    case 'capability_decide':
      port = ports.decideCapability;
      break;
    case 'ask_answer':
      port = ports.answerAsk;
      break;
    case 'mode_set':
      port = ports.setMode;
      break;
  }
  if (!port)
    return { status: 'refused', code: 'not_supported', message: `${action} is not available here` };
  let r: MindAdminPortResult;
  try {
    r = port(parsed.data as never);
  } catch {
    return { status: 'failed', code: 'mind_failed', message: `${action} failed` };
  }
  if (r.ok) return { status: 'applied', code: 'ok', message: r.message.slice(0, 300) };
  return r.error.code === 'failed'
    ? { status: 'failed', code: 'mind_failed', message: r.error.message.slice(0, 300) }
    : { status: 'refused', code: r.error.code, message: r.error.message.slice(0, 300) };
}
