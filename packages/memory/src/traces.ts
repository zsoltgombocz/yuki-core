import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  renameSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Clock, Logger } from '@yuki/kernel';
import { toError } from '@yuki/kernel';
import { z } from 'zod';
import { visibilitySchema } from '@yuki/events';
import { canSee, type Audience } from './visibility.js';

/** One item a context layer included. */
export const traceItemSchema = z.strictObject({ id: z.string(), kind: z.string() });
export type TraceItem = z.infer<typeof traceItemSchema>;

/** One context layer as assembled. */
export const layerTraceSchema = z.strictObject({
  layer: z.enum(['core', 'now', 'person', 'today', 'recall', 'history', 'turn', 'state']),
  tokens: z.number().int(),
  items: z.array(traceItemSchema),
  /** Items left out by the budget. */
  dropped: z.number().int().optional(),
});
export type LayerTrace = z.infer<typeof layerTraceSchema>;

/** One model call of the run, exactly as sent and received. */
export const llmExchangeSchema = z.strictObject({
  purpose: z.string(),
  role: z.string(),
  /** The request messages as sent (image bytes replaced by their size). */
  request: z.array(z.unknown()),
  toolNames: z.array(z.string()),
  /** The context total the request was built for. */
  contextLimit: z.number().int().optional(),
  /** Context rebuilds by the client: a smaller fallback window, or the one retry after a too-long rejection. */
  adjustments: z
    .array(
      z.strictObject({
        model: z.string(),
        reason: z.enum(['model_limit', 'too_long']),
        limitTokens: z.number().int(),
      }),
    )
    .optional(),
  response: z
    .strictObject({
      model: z.string(),
      /** The provider that served the call (OpenRouter), when reported. */
      provider: z.string().optional(),
      fallback: z.boolean(),
      /** Raw content, mood tag included. */
      content: z.string(),
      toolCalls: z.array(z.strictObject({ name: z.string(), arguments: z.string() })),
      inputTokens: z.number(),
      outputTokens: z.number(),
      cachedTokens: z.number(),
      costUsd: z.number(),
      latencyMs: z.number(),
      /** The model's reasoning text (trace only; never part of the reply). */
      reasoning: z.string().optional(),
      /** The reasoning effort sent, when the model's capability raised it above the role's. */
      reasoningEffort: z.string().optional(),
    })
    .optional(),
  error: z.string().optional(),
});
export type LlmExchange = z.infer<typeof llmExchangeSchema>;

/** One tool call with its full (capped) result. */
export const toolTraceSchema = z.strictObject({
  name: z.string(),
  arguments: z.string(),
  ok: z.boolean(),
  result: z.string(),
  truncated: z.boolean(),
});
export type ToolTrace = z.infer<typeof toolTraceSchema>;

/** Current trace schema version (`docs/contracts/trace.schema.json`). */
export const TRACE_SCHEMA_VERSION = 1;

/**
 * Debug trace of one agent run. Local only, owner-only, labeled
 * with the run's taint; never in a context, the activity log, backups or exports.
 */
export const runTraceSchema = z.strictObject({
  schemaVersion: z.literal(TRACE_SCHEMA_VERSION),
  runId: z.string(),
  createdAt: z.string(),
  lane: z.string(),
  kind: z.string(),
  purpose: z.string(),
  /** The run's final taint: who may see this trace. */
  visibility: visibilitySchema,
  outcome: z.string().optional(),
  error: z.string().optional(),
  /** Why the orchestrator ran this turn. */
  turn: z
    .strictObject({
      id: z.string(),
      kind: z.string(),
      source: z.string(),
      addressed: z.boolean(),
      priority: z.number(),
      events: z.number().int(),
      waitedMs: z.number(),
      reason: z.string(),
      person: z.string().optional(),
      proactive: z
        .strictObject({ origin: z.string(), reasons: z.array(z.string()), late: z.boolean() })
        .optional(),
    })
    .optional(),
  context: z
    .strictObject({
      layers: z.array(layerTraceSchema),
      totalTokens: z.number().int(),
      /** The total budget: the role's, or the model clamp when lower. */
      limitTokens: z.number().int().optional(),
      overBudget: z.boolean(),
    })
    .optional(),
  /**
   * The State block the run was given (where things stand with the person,
   * what happened since, herself): its items with their scores, what the
   * budget left out, and the label it carried.
   */
  state: z
    .strictObject({
      text: z.string().optional(),
      tokens: z.number().int(),
      items: z.array(
        z.strictObject({
          id: z.string(),
          section: z.enum(['with_you', 'since', 'me', 'abilities']),
          score: z.number(),
        }),
      ),
      leftOut: z.array(z.strictObject({ id: z.string(), score: z.number() })),
      /** The person the State was about, if any. */
      personId: z.string().optional(),
      label: visibilitySchema.optional(),
    })
    .optional(),
  llm: z.array(llmExchangeSchema),
  tools: z.array(toolTraceSchema),
  /** The promise checker's verdict, as recorded. */
  promise: z.unknown().optional(),
  /** Where the reply's mood came from: the model's own tag, or the utility classifier. */
  mood: z
    .strictObject({
      source: z.enum(['tag', 'classifier']),
      value: z.string().nullable(),
      /** The classifier call failed; the reply went out without a mood. */
      error: z.string().optional(),
    })
    .optional(),
  /** The expression code added to the reply; `value` null when none was added. */
  expression: z
    .strictObject({
      mood: z.string().nullable(),
      value: z.string().nullable(),
      position: z.enum(['start', 'end']),
      /** Pool entries skipped because the lane's recent messages used them. */
      skippedRecent: z.number().int(),
      /** Emoji or kaomoji the model wrote anyway, removed before delivery. */
      stripped: z.boolean(),
    })
    .optional(),
  /**
   * Tool-call leak guard: replies that wrote a tool call as text
   * instead of calling it, and what was done (retry with a note, the fallback
   * model, or the reply dropped).
   */
  toolLeaks: z
    .array(
      z.strictObject({
        model: z.string(),
        snippet: z.string(),
        action: z.enum(['retry', 'fallback', 'dropped']),
      }),
    )
    .optional(),
  /**
   * Empty promise guard: replies that announced an action
   * ("let me check") without calling a tool for it, the tools that would have
   * done it, and what was done (retry, fallback, or sent as is).
   */
  promiseWithoutAction: z
    .array(
      z.strictObject({
        model: z.string(),
        phrase: z.string(),
        expected: z.array(z.string()),
        action: z.enum(['retry', 'fallback', 'sent']),
      }),
    )
    .optional(),
  /** The model's own explanation (`debug.rationale`); not verified. */
  rationale: z.strictObject({ label: z.string(), text: z.string() }).optional(),
  /**
   * The closing classifier on this message turn: its answer, whether it counted
   * (`leaving` after the confidence threshold), or why there is none (`timeout`, `error`).
   */
  closing: z
    .strictObject({
      status: z.enum(['ok', 'timeout', 'error', 'off']),
      leaving: z.boolean(),
      confidence: z.number().optional(),
      activity: z.string().nullable().optional(),
      /** Minutes until the activity, when the person stated a time. */
      inMinutes: z.number().optional(),
      latencyMs: z.number().optional(),
      error: z.string().optional(),
    })
    .optional(),
  repetition: z
    .strictObject({
      similarity: z.number(),
      threshold: z.number(),
      regenerated: z.boolean(),
      rephraseRunId: z.string().optional(),
      rephraseOf: z.string().optional(),
    })
    .optional(),
  /**
   * The length check: the draft's length against the limit for this turn, and whether it
   * was written again shorter (`kept`: which of the two went out).
   */
  length: z
    .strictObject({
      chars: z.number().int(),
      limit: z.number().int(),
      regenerated: z.boolean(),
      /** The length of the shorter attempt. */
      retryChars: z.number().int().optional(),
      kept: z.enum(['first', 'shorter']).optional(),
      shortenRunId: z.string().optional(),
      shortenOf: z.string().optional(),
    })
    .optional(),
  /** Output content filter hits: layer and category only, never the matched words. */
  contentFilter: z
    .array(
      z.strictObject({
        layer: z.enum(['blocklist', 'topic']),
        category: z.string(),
        action: z.enum(['rewritten', 'deflected', 'held', 'logged']),
      }),
    )
    .optional(),
  guard: z
    .strictObject({
      decision: z.enum(['passed', 'held', 'not_public']),
      reason: z.string().optional(),
    })
    .optional(),
  delivery: z
    .strictObject({
      status: z.enum(['delivered', 'queued', 'held', 'failed', 'not_sent']),
      text: z.string().optional(),
      platformMessageIds: z.array(z.string()).optional(),
      reason: z.string().optional(),
      at: z.string(),
    })
    .optional(),
});
export type RunTrace = z.infer<typeof runTraceSchema>;

/** Who reads a trace: an output audience (sees what it may see), or the local operator (`yukictl`). */
export type TraceReader = Audience | { kind: 'operator' };

/** The trace store. */
export interface TraceStore {
  /** Write (or replace) a run's trace. Never throws. */
  write(trace: RunTrace): void;
  /** Merge top-level fields into a stored trace. Never throws. */
  amend(
    runId: string,
    patch: Partial<Omit<RunTrace, 'runId' | 'schemaVersion' | 'visibility'>>,
  ): void;
  /** A trace the reader may see; private traces only for the operator or their audience. */
  read(runId: string, reader: TraceReader): RunTrace | undefined;
  /** Whether a run has a trace (reads no content). */
  exists(runId: string): boolean;
  /** Delete traces older than the retention; returns how many day folders went. */
  prune(): number;
}

const MAX_FIELD = 20_000;

/** Files written before the field was renamed carry `version: 1`. */
const storedTraceSchema = z.preprocess((raw) => {
  if (typeof raw !== 'object' || raw === null || !('version' in raw)) return raw;
  const { version, ...rest } = raw as Record<string, unknown>;
  return { ...rest, schemaVersion: version };
}, runTraceSchema);

/**
 * Traces as gzip JSON files under `{dir}/{YYYY-MM-DD}/{runId}.json.gz`. A
 * folder of its own so backups exclude it by path.
 */
export function createTraceStore(deps: {
  dir: string;
  retentionDays: number;
  clock: Clock;
  logger: Logger;
}): TraceStore {
  const dayOf = (iso: string): string => iso.slice(0, 10);
  const fileOf = (day: string, runId: string): string => join(deps.dir, day, `${runId}.json.gz`);
  const safeId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);

  const locate = (runId: string): string | undefined => {
    if (!safeId(runId) || !existsSync(deps.dir)) return undefined;
    for (const day of readdirSync(deps.dir).sort().reverse()) {
      const f = fileOf(day, runId);
      if (existsSync(f)) return f;
    }
    return undefined;
  };

  const load = (file: string): RunTrace | undefined => {
    try {
      const raw: unknown = JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));
      const parsed = storedTraceSchema.safeParse(raw);
      if (!parsed.success) deps.logger.warn({ file }, 'trace file does not match the schema');
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  };

  const save = (file: string, t: RunTrace): void => {
    mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, gzipSync(JSON.stringify(t)), { mode: 0o600 });
    renameSync(tmp, file);
  };

  return {
    write(trace) {
      try {
        if (!safeId(trace.runId)) return;
        save(fileOf(dayOf(trace.createdAt), trace.runId), capTrace(trace));
      } catch (e) {
        deps.logger.warn({ err: toError(e), run_id: trace.runId }, 'trace not written');
      }
    },
    amend(runId, patch) {
      try {
        const file = locate(runId);
        const t = file ? load(file) : undefined;
        if (!file || !t) return;
        save(file, capTrace({ ...t, ...patch }));
      } catch (e) {
        deps.logger.warn({ err: toError(e), run_id: runId }, 'trace not amended');
      }
    },
    exists(runId) {
      return locate(runId) !== undefined;
    },
    read(runId, reader) {
      const file = locate(runId);
      const t = file ? load(file) : undefined;
      if (!t) return undefined;
      if (reader.kind === 'operator') return t;
      return canSee(t.visibility, reader) ? t : undefined;
    },
    prune() {
      if (!existsSync(deps.dir)) return 0;
      const cutoff = dayOf(
        new Date(deps.clock.nowMs() - deps.retentionDays * 86_400_000).toISOString(),
      );
      let n = 0;
      for (const day of readdirSync(deps.dir)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) {
          rmSync(join(deps.dir, day), { recursive: true, force: true });
          n++;
        }
      }
      return n;
    },
  };
}

const cap = (s: string): string => (s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}…[cut]` : s);

/** Cap tool results and very long strings so one trace stays small. */
function capTrace(t: RunTrace): RunTrace {
  return {
    ...t,
    tools: t.tools.map((x) => ({
      ...x,
      truncated: x.truncated || x.result.length > MAX_FIELD,
      result: cap(x.result),
    })),
  };
}
