import {
  err,
  ok,
  type Clock,
  type Config,
  type Logger,
  type ModelRole,
  type MoodMode,
  type ReasoningEffort,
  type Result,
} from '@yuki/kernel';
import type { LlmCallRepository } from '@yuki/memory';
import type { BudgetGuard } from './budget.js';
import { priceCost } from './cost.js';
import {
  llmError,
  type BackendResponse,
  type CallOptions,
  type ContextAdjustment,
  type LlmError,
  type LlmProvider,
  type LlmRequest,
  type LlmStreamChunk,
  type ModelBackend,
} from './types.js';

/** A model was replaced by the next one in its role's chain (activity log ⚠️). */
export type FallbackNotice = {
  type: 'fallback';
  role: ModelRole;
  from: string;
  to: string;
  reason: string;
};

/** A too-long request was rebuilt smaller and retried (activity log ⚠️). */
export type ContextNotice = {
  type: 'context_reduced';
  role: ModelRole;
  model: string;
  reason: 'too_long';
  fromTokens: number;
  limitTokens: number;
};

/**
 * A model rejected a request without reasoning and has no `reasoning`
 * capability entry: the client retried once with {@link REASONING_RETRY_EFFORT}
 * (activity log hint: add the capability).
 */
export type ReasoningNotice = {
  type: 'reasoning_forced';
  role: ModelRole;
  model: string;
  effort: ReasoningEffort;
  /** The config key to add. */
  hint: string;
};

/** Effort of the one retry after a `reasoning_required` rejection. */
export const REASONING_RETRY_EFFORT: ReasoningEffort = 'low';

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
};

/**
 * The effort to send to a model: the role's effort, raised to the
 * model's `min_effort` when the model requires reasoning.
 */
export function effortFor(
  cap: Config['llm']['capabilities'][string] | undefined,
  effort: ReasoningEffort,
): ReasoningEffort {
  const r = cap?.reasoning;
  if (r?.required !== true) return effort;
  return EFFORT_RANK[effort] < EFFORT_RANK[r.min_effort] ? r.min_effort : effort;
}

/** How a model's reply gets its mood; `inline` unless configured. */
export function moodModeOf(capabilities: Config['llm']['capabilities'], model: string): MoodMode {
  return capabilities[model]?.mood_mode ?? 'inline';
}

/** Share of the window kept free for estimation error. */
export const CONTEXT_MARGIN = 0.1;
/** How much smaller the one retry after a too-long rejection is. */
export const TOO_LONG_REDUCTION = 0.3;

/**
 * The largest context total for a model: `max_context − max_output − 10%`
 * of the window; undefined when the window is not configured.
 */
export function contextLimitOf(
  cap:
    { max_context_tokens?: number | undefined; max_output_tokens?: number | undefined } | undefined,
): number | undefined {
  if (cap?.max_context_tokens === undefined) return undefined;
  const max = cap.max_context_tokens;
  return Math.max(0, Math.floor(max - (cap.max_output_tokens ?? 0) - max * CONTEXT_MARGIN));
}

/** Dependencies of {@link createLlmClient}. */
export type LlmClientDeps = {
  backend: ModelBackend;
  config: Pick<
    Config['llm'],
    'roles' | 'reasoning' | 'prices' | 'request_timeout_ms' | 'capabilities'
  >;
  budget: BudgetGuard;
  calls: Pick<LlmCallRepository, 'record'>;
  clock: Clock;
  logger: Logger;
  notify: (notice: FallbackNotice | ContextNotice | ReasoningNotice) => void;
  /** Random source for jitter (default `Math.random`). */
  random?: () => number;
  /** Retries per model for retryable errors (2). */
  retries?: number;
  /** Base backoff in ms (doubles per retry). */
  backoffBaseMs?: number;
  /** A `Retry-After` longer than this skips to the next model instead of waiting. */
  maxRetryAfterMs?: number;
};

/**
 * Whether a call belongs to the inner life: the mind loop (`mind`) and the
 * hourly heartbeat. They share `budget.inner_life_share` of the day's budget;
 * replies, nightly upkeep and utility calls do not count.
 */
export function isInnerLife(opts: Pick<CallOptions, 'origin' | 'purpose'>): boolean {
  return opts.origin === 'mind' || (opts.origin === 'slow_loop' && opts.purpose === 'heartbeat');
}

/**
 * The guarded client: budget guard → role fallback chain → retries with
 * jittered exponential backoff honoring `Retry-After` → recording every
 * attempt in `llm_calls`. This is the only {@link LlmProvider}.
 */
export function createLlmClient(deps: LlmClientDeps): LlmProvider {
  const retries = deps.retries ?? 2;
  const base = deps.backoffBaseMs ?? 1000;
  const maxRetryAfter = deps.maxRetryAfterMs ?? 60_000;
  const random = deps.random ?? Math.random;

  const chainFor = (role: ModelRole): string[] => {
    const r = deps.config.roles[role];
    return [r.model, ...r.fallback];
  };

  /**
   * Images go only to models marked `images: true` in `llm.capabilities`; for
   * any other model (e.g. a text-only fallback) they are replaced by text.
   */
  const forModel = (model: string, req: LlmRequest): LlmRequest => {
    if (deps.config.capabilities[model]?.images === true) return req;
    const hasImages = req.messages.some(
      (m) =>
        m.role === 'user' &&
        typeof m.content !== 'string' &&
        m.content.some((p) => p.type === 'image'),
    );
    if (!hasImages) return req;
    return {
      ...req,
      messages: req.messages.map((m) =>
        m.role !== 'user' || typeof m.content === 'string'
          ? m
          : {
              ...m,
              content: m.content.map((p) =>
                p.type === 'image'
                  ? {
                      type: 'text' as const,
                      text: p.fallbackText ?? '[image: this model cannot see images]',
                    }
                  : p,
              ),
            },
      ),
    };
  };

  /**
   * Sampling for one model: the request's own values win, then the
   * model's `sampling` overrides, then the role's. Provider routing comes from
   * the request, else from the model's `provider` entry.
   */
  const withSampling = (role: ModelRole, model: string, req: LlmRequest): LlmRequest => {
    const r = deps.config.roles[role];
    const cap = deps.config.capabilities[model];
    const s = cap?.sampling;
    const topP = req.topP ?? s?.top_p ?? r.top_p ?? undefined;
    const minP = req.minP ?? s?.min_p ?? r.min_p ?? undefined;
    const repetition =
      req.repetitionPenalty ?? s?.repetition_penalty ?? r.repetition_penalty ?? undefined;
    const presence = req.presencePenalty ?? r.presence_penalty ?? undefined;
    const frequency = req.frequencyPenalty ?? r.frequency_penalty ?? undefined;
    const provider = req.provider ?? cap?.provider;
    return {
      ...req,
      temperature: req.temperature ?? s?.temperature ?? r.temperature,
      ...(topP !== undefined ? { topP } : {}),
      ...(minP !== undefined ? { minP } : {}),
      ...(repetition !== undefined ? { repetitionPenalty: repetition } : {}),
      ...(presence !== undefined ? { presencePenalty: presence } : {}),
      ...(frequency !== undefined ? { frequencyPenalty: frequency } : {}),
      ...(provider !== undefined ? { provider } : {}),
    };
  };

  /** Cap `max_tokens` at the model's `max_output_tokens`. */
  const withOutputCap = (model: string, req: LlmRequest): LlmRequest => {
    // `contextLimit` and `rebuild` are for the client only; the backend gets plain data.
    const { contextLimit: _limit, rebuild: _rebuild, ...plain } = req;
    const max = deps.config.capabilities[model]?.max_output_tokens;
    if (max === undefined) return plain;
    return { ...plain, maxTokens: Math.min(plain.maxTokens ?? max, max) };
  };

  const cost = (res: BackendResponse): number => {
    if (res.costUsd !== undefined) return res.costUsd;
    const priced = priceCost(deps.config.prices, res.model, res.usage);
    if (priced === undefined) {
      deps.logger.warn(
        { model: res.model },
        'no cost reported and no price configured; recording 0',
      );
      return 0;
    }
    return priced;
  };

  /** Run one attempt with a per-attempt timeout driven by the injected clock. */
  const attempt = async (
    model: string,
    req: LlmRequest,
    opts: CallOptions,
    reasoning: Config['llm']['reasoning'][ModelRole],
  ): Promise<{ result: Result<BackendResponse, LlmError>; latencyMs: number }> => {
    const ac = new AbortController();
    const state = { timedOut: false };
    const timer = deps.clock.setTimeout(() => {
      state.timedOut = true;
      ac.abort(new Error('timeout'));
    }, deps.config.request_timeout_ms);
    const onAbort = (): void => {
      ac.abort(new Error('aborted'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const started = deps.clock.nowMs();
    try {
      let result = await deps.backend.complete(model, forModel(model, req), {
        signal: ac.signal,
        reasoning,
      });
      if (!result.ok && result.error.code === 'aborted' && state.timedOut) {
        result = err(
          llmError('timeout', `no response within ${String(deps.config.request_timeout_ms)} ms`),
        );
      }
      return { result, latencyMs: deps.clock.nowMs() - started };
    } finally {
      deps.clock.clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  };

  const record = (
    opts: CallOptions,
    role: ModelRole,
    model: string,
    n: number,
    latencyMs: number,
    result: Result<BackendResponse, LlmError>,
  ): number => {
    const usd = result.ok ? cost(result.value) : 0;
    deps.calls.record({
      ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
      role,
      model: result.ok ? result.value.model : model,
      purpose: opts.purpose,
      attempt: n,
      inputTokens: result.ok ? result.value.usage.inputTokens : 0,
      cachedTokens: result.ok ? result.value.usage.cachedInputTokens : 0,
      outputTokens: result.ok ? result.value.usage.outputTokens : 0,
      costUsd: usd,
      latencyMs,
      outcome: result.ok ? 'ok' : result.error.code,
      ...(result.ok ? {} : { error: result.error.message }),
      ...(isInnerLife(opts) ? { innerLife: true } : {}),
    });
    return usd;
  };

  const backoff = (n: number, e: LlmError): number | 'skip' => {
    if (e.retryAfterMs !== undefined)
      return e.retryAfterMs > maxRetryAfter ? 'skip' : e.retryAfterMs;
    const exp = base * 2 ** (n - 1);
    return exp + Math.floor(random() * exp);
  };

  const decide = (opts: CallOptions): Result<ModelRole, LlmError> => {
    const d = deps.budget.decide(opts.role, opts.origin, isInnerLife(opts));
    if (!d.allow) return err(llmError('budget_exceeded', d.reason, { retryable: false }));
    if (d.downgraded) deps.logger.info({ from: opts.role, to: d.role }, 'budget: role downgraded');
    return ok(d.role);
  };

  return {
    async complete(req, opts) {
      if (opts.signal?.aborted === true) return err(llmError('aborted', 'aborted before the call'));
      const decided = decide(opts);
      if (!decided.ok) return decided;
      const role = decided.value;
      if (opts.model !== undefined && role !== opts.role)
        return err(
          llmError('budget_exceeded', 'budget: no cheaper stand-in for the chosen model', {
            retryable: false,
          }),
        );
      const reasoning = deps.config.reasoning[opts.role];
      const full = opts.model !== undefined ? [opts.model] : chainFor(role);
      const chain = full.filter((m) => !(opts.skipModels ?? []).includes(m));
      let last: LlmError = llmError(
        'all_models_failed',
        chain.length < full.length
          ? 'every model left in the chain was skipped'
          : 'no model configured',
      );
      // Context window safety: the messages follow the model actually called.
      // Sampling follows the requested role (a budget downgrade keeps the chat voice settings)
      // and the model actually called (its own overrides).
      let current = req;
      let built = req.contextLimit;
      let reduced = false;
      const adjustments: ContextAdjustment[] = [];
      const withAdjustments = (e: LlmError): LlmError =>
        adjustments.length > 0 ? { ...e, contextAdjustments: adjustments } : e;

      for (const [i, model] of chain.entries()) {
        const limit = contextLimitOf(deps.config.capabilities[model]);
        if (current.rebuild && limit !== undefined && (built === undefined || limit < built)) {
          current = { ...current, messages: current.rebuild(limit) };
          adjustments.push({ model, reason: 'model_limit', limitTokens: limit });
          deps.logger.info(
            { role, model, from_tokens: built ?? null, limit_tokens: limit },
            'context rebuilt for the model window',
          );
          built = limit;
        }
        let n = 0;
        let effort = effortFor(deps.config.capabilities[model], reasoning);
        let forced = false;
        for (;;) {
          n += 1;
          const { result, latencyMs } = await attempt(
            model,
            withOutputCap(model, withSampling(opts.role, model, current)),
            opts,
            effort,
          );
          const usd = record(opts, role, model, n, latencyMs, result);
          if (result.ok) {
            return ok({
              ...result.value,
              costUsd: usd,
              latencyMs,
              fallback: model !== full[0] || role !== opts.role,
              ...(effort !== reasoning ? { reasoningEffort: effort } : {}),
              ...(adjustments.length > 0
                ? { contextAdjustments: adjustments, sentMessages: current.messages }
                : {}),
            });
          }
          last = result.error;
          const e = result.error;
          deps.logger.warn(
            { role, model, attempt: n, code: e.code, error: e.message },
            'llm attempt failed',
          );
          if (e.code === 'aborted' || e.code === 'auth' || e.code === 'payment')
            return err(withAdjustments(e));
          // Reasoning required but not configured: retry this model once with the lowest effort.
          if (
            e.code === 'reasoning_required' &&
            !forced &&
            deps.config.capabilities[model]?.reasoning === undefined &&
            EFFORT_RANK[effort] < EFFORT_RANK[REASONING_RETRY_EFFORT]
          ) {
            forced = true;
            effort = REASONING_RETRY_EFFORT;
            deps.notify({
              type: 'reasoning_forced',
              role,
              model,
              effort,
              hint: `llm.capabilities.${model}.reasoning`,
            });
            continue;
          }
          // Too long: rebuild 30% smaller and retry this model, once per call.
          if (e.code === 'context_too_long' && !reduced && current.rebuild && built !== undefined) {
            reduced = true;
            const smaller = Math.floor(built * (1 - TOO_LONG_REDUCTION));
            current = { ...current, messages: current.rebuild(smaller) };
            adjustments.push({ model, reason: 'too_long', limitTokens: smaller });
            deps.notify({
              type: 'context_reduced',
              role,
              model,
              reason: 'too_long',
              fromTokens: built,
              limitTokens: smaller,
            });
            built = smaller;
            continue;
          }
          if (!e.retryable || n > retries) break;
          const wait = backoff(n, e);
          if (wait === 'skip') break;
          try {
            await deps.clock.sleep(wait, opts.signal);
          } catch {
            return err(llmError('aborted', 'aborted while waiting to retry'));
          }
        }
        const next = chain[i + 1];
        if (next !== undefined) {
          deps.notify({
            type: 'fallback',
            role,
            from: model,
            to: next,
            reason: `${last.code}: ${last.message}`,
          });
        }
      }
      return err(
        withAdjustments(
          llmError(
            'all_models_failed',
            `all models for role ${role} failed; last: ${last.code}: ${last.message}`,
            {
              retryable: false,
              ...(last.status !== undefined ? { status: last.status } : {}),
            },
          ),
        ),
      );
    },

    async *stream(req, opts): AsyncIterable<LlmStreamChunk> {
      const decided = decide(opts);
      if (!decided.ok) {
        yield { type: 'error', error: decided.error };
        return;
      }
      const role = decided.value;
      const reasoning = deps.config.reasoning[opts.role];
      const chain = chainFor(role);
      const signal = opts.signal ?? new AbortController().signal;
      for (const [i, model] of chain.entries()) {
        const started = deps.clock.nowMs();
        let produced = false;
        let failure: LlmError | undefined;
        for await (const chunk of deps.backend.stream(
          model,
          forModel(model, withOutputCap(model, withSampling(opts.role, model, req))),
          {
            signal,
            reasoning: effortFor(deps.config.capabilities[model], reasoning),
          },
        )) {
          if (chunk.type === 'text') {
            produced = true;
            yield chunk;
          } else if (chunk.type === 'done') {
            const latencyMs = deps.clock.nowMs() - started;
            const usd = record(opts, role, model, 1, latencyMs, ok(chunk.response));
            yield { type: 'done', response: { ...chunk.response, costUsd: usd, latencyMs } };
            return;
          } else {
            failure = chunk.error;
            record(opts, role, model, 1, deps.clock.nowMs() - started, err(chunk.error));
            break;
          }
        }
        const next = chain[i + 1];
        // Only fall back before any text reached the caller.
        if (!failure || produced || !failure.retryable || next === undefined) {
          yield {
            type: 'error',
            error: failure ?? llmError('invalid_response', 'stream ended without a result'),
          };
          return;
        }
        deps.notify({
          type: 'fallback',
          role,
          from: model,
          to: next,
          reason: `${failure.code}: ${failure.message}`,
        });
      }
    },
  };
}
