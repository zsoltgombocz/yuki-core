import { z } from 'zod';

/** One request to `yuki-shd` (one JSON line). */
export const shellRequestSchema = z.strictObject({
  id: z.string().min(1).max(64),
  command: z.string().min(1).max(20_000),
  /** Relative to the workspace (default: the workspace root); never outside it. */
  cwd: z.string().max(1_000).optional(),
  timeout_ms: z.number().int().positive().max(3_600_000),
  stdin: z.string().max(1_000_000).optional(),
});
/** A request to the shell runner. */
export type ShellRequest = z.infer<typeof shellRequestSchema>;

/** Why the runner refused a request (no process was started). */
export const SHELL_ERROR_CODES = ['bad_request', 'cwd_outside_workspace', 'spawn_failed'] as const;

/** One answer of `yuki-shd` (one JSON line). */
export const shellResponseSchema = z.strictObject({
  id: z.string(),
  /** Exit code; -1 when killed (timeout, output limit) or never started. */
  exit_code: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  /** Output over the limit, or killed at the timeout. */
  truncated: z.boolean(),
  timed_out: z.boolean().default(false),
  duration_ms: z.number().int().nonnegative(),
  /** Workspace files outside `notes/` that the command created, changed or deleted (capped). */
  changed: z.array(z.string()).default([]),
  error: z.strictObject({ code: z.enum(SHELL_ERROR_CODES), message: z.string() }).optional(),
});
/** An answer of the shell runner. */
export type ShellResponse = z.infer<typeof shellResponseSchema>;
