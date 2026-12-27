import { z } from 'zod';
import { err, redactDeep, type Result } from '@yuki/kernel';
import type { ToolDefinition } from '@yuki/llm';
import type { ToolCallRepository } from '@yuki/memory';
import {
  toolError,
  type AnyTool,
  type RunKind,
  type ToolContext,
  type ToolFailure,
} from './tool.js';

/** Outcome of one tool call as seen by the loop. */
export type ToolCallResult = { ok: boolean; content: string; code?: string };

/** The tool registry. */
export interface ToolRegistry {
  /** Tool definitions for the model, for one run kind. */
  definitions(runKind: RunKind): ToolDefinition[];
  /** Validate, execute (with timeout), cap, and record one call. */
  call(name: string, rawArgs: string, ctx: ToolContext): Promise<ToolCallResult>;
  /** Names of registered tools. */
  names(): string[];
}

/** Marker appended to truncated results. */
export const TRUNCATED_MARKER = '\n[…truncated]';

/** Create a {@link ToolRegistry}. */
export function createToolRegistry(deps: {
  tools: readonly AnyTool[];
  toolCalls: Pick<ToolCallRepository, 'record'>;
}): ToolRegistry {
  const byName = new Map(deps.tools.map((t) => [t.name, t]));
  if (byName.size !== deps.tools.length) throw new Error('duplicate tool names');
  const schemas = new Map(
    deps.tools.map((t) => [
      t.name,
      z.toJSONSchema(t.schema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>,
    ]),
  );

  const allowed = (t: AnyTool, kind: RunKind): boolean => !t.runKinds || t.runKinds.includes(kind);

  const failure = (f: ToolFailure): string =>
    JSON.stringify({
      error: {
        code: f.code,
        message: f.message,
        ...(f.details !== undefined ? { details: f.details } : {}),
      },
    });

  const execute = async (
    tool: AnyTool,
    rawArgs: string,
    ctx: ToolContext,
  ): Promise<{ result: Result<string, ToolFailure>; args: unknown }> => {
    let parsedJson: unknown;
    try {
      parsedJson = rawArgs.trim() === '' ? {} : JSON.parse(rawArgs);
    } catch {
      return {
        result: err(toolError('invalid_arguments', 'arguments are not valid JSON')),
        args: rawArgs,
      };
    }
    const parsed = tool.schema.safeParse(parsedJson);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => ({
        path: i.path.map(String).join('.') || '(root)',
        message: i.message,
      }));
      return {
        result: err(toolError('invalid_arguments', 'arguments do not match the schema', issues)),
        args: parsedJson,
      };
    }
    const ac = new AbortController();
    const onAbort = (): void => {
      ac.abort();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof ctx.clock.setTimeout> | undefined;
    const timeout = new Promise<Result<string, ToolFailure>>((resolve) => {
      timer = ctx.clock.setTimeout(() => {
        ac.abort();
        resolve(
          err(
            toolError('timeout', `${tool.name} did not finish within ${String(tool.timeoutMs)} ms`),
          ),
        );
      }, tool.timeoutMs);
    });
    try {
      // Started inside a promise so a tool that throws synchronously (before
      // returning its promise) fails like one that rejects, not the whole run.
      const run = Promise.resolve()
        .then(() => tool.execute(parsed.data, { ...ctx, signal: ac.signal }))
        .catch((e: unknown) =>
          err({
            ...toolError('tool_failed', `${tool.name} failed unexpectedly`),
            internal: e instanceof Error ? e.message : String(e),
          }),
        );
      return { result: await Promise.race([run, timeout]), args: parsed.data };
    } finally {
      if (timer !== undefined) ctx.clock.clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
  };

  return {
    names: () => [...byName.keys()],
    definitions: (kind) =>
      deps.tools
        .filter((t) => allowed(t, kind))
        .map((t) => ({
          name: t.name,
          description: t.describe?.() ?? t.description,
          parameters: schemas.get(t.name) ?? {},
        })),
    async call(name, rawArgs, ctx) {
      const started = ctx.clock.nowMs();
      const tool = byName.get(name);
      let outcome: { result: Result<string, ToolFailure>; args: unknown };
      if (!tool || !allowed(tool, ctx.runKind)) {
        outcome = {
          result: err(toolError('unknown_tool', `no tool named ${name} is available`)),
          args: rawArgs,
        };
      } else {
        outcome = await execute(tool, rawArgs, ctx);
      }
      const r = outcome.result;
      let content = r.ok ? r.value : failure(r.error);
      const cap = tool?.resultCap ?? 4000;
      if (content.length > cap) content = content.slice(0, cap) + TRUNCATED_MARKER;
      deps.toolCalls.record({
        runId: ctx.runId,
        tool: name,
        argsRedacted: redactDeep(outcome.args),
        resultSummary: r.ok
          ? `ok (${String(content.length)} chars)`
          : `${r.error.code}: ${r.error.message}${r.error.internal !== undefined ? ` (${r.error.internal})` : ''}`.slice(
              0,
              300,
            ),
        ok: r.ok,
        durationMs: ctx.clock.nowMs() - started,
      });
      return r.ok ? { ok: true, content } : { ok: false, content, code: r.error.code };
    },
  };
}
