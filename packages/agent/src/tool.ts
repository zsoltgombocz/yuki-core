import type { z } from 'zod';
import type { AppError, ChannelId, Clock, PersonId, Result, RunId } from '@yuki/kernel';
import type { PersonRef } from '@yuki/events';
import type { Audience, Taint } from '@yuki/memory';

/** What kind of run a tool is called from. */
export type RunKind = 'chat' | 'proactive' | 'slow';

/** Everything a tool may know about the run calling it. */
export type ToolContext = {
  runId: RunId;
  runKind: RunKind;
  /** Output audience of the run; every read is filtered by it. */
  audience: Audience;
  /** The run's taint; reads join it, writes use it. */
  taint: Taint;
  lane: ChannelId;
  /**
   * Author of the current turn, taken from the event by code. Absent in
   * slow-loop runs. Never derived from model output.
   */
  turnAuthor?: PersonRef;
  /** The person the run is about (speaker, proactive recipient, or job subject). */
  subject?: { id: PersonId; name: string };
  /**
   * The commitment this run works on (a background step for one), set by the
   * loop. A missing capability that keeps blocking it becomes a question to the owner.
   */
  commitmentId?: string;
  clock: Clock;
  signal: AbortSignal;
};

/**
 * A tool failure returned to the model as a structured error, never thrown.
 * `message` is short and human-readable; `internal` (raw cause) is recorded
 * in `tool_calls` and never sent to the model.
 */
export type ToolFailure = AppError & { details?: unknown; internal?: string };

/** Build a {@link ToolFailure}. */
export function toolError(code: string, message: string, details?: unknown): ToolFailure {
  return details === undefined ? { code, message } : { code, message, details };
}

/** A tool definition. */
export type ToolSpec<S extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  /** A description computed when the definitions are built (e.g. the current user tools). */
  describe?: () => string;
  schema: S;
  /** Per-call timeout in ms. */
  timeoutMs: number;
  /** Results longer than this many characters are truncated with a marker. */
  resultCap: number;
  /** Runs allowed to use this tool (default: all). */
  runKinds?: readonly RunKind[];
  /**
   * What the arguments must look like, with a tiny valid example: added to the answer when a
   * call does not fit the schema, so the next call can be right.
   */
  argumentHelp?: string;
  /** Run the tool. Arguments are already validated. */
  execute(args: z.infer<S>, ctx: ToolContext): Promise<Result<string, ToolFailure>>;
};

/** A tool with its schema type erased, for registries. */
export type AnyTool = ToolSpec;

/** Define a tool with inferred argument types. */
export function defineTool<S extends z.ZodType>(spec: ToolSpec<S>): AnyTool {
  return spec;
}
