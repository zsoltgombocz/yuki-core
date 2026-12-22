import { err, ok, type Clock, type Logger, type Result } from '@yuki/kernel';
import type { LlmCallRepository } from '@yuki/memory';
import { z } from 'zod';
import type { BudgetGuard } from './budget.js';
import { llmError, type LlmError } from './types.js';

/** Turns texts into vectors for semantic recall. */
export interface Embedder {
  /** The model, as vectors are stored under it. */
  readonly model: string;
  /** One vector per text, in order. Every call is recorded with its cost. */
  embed(texts: readonly string[], purpose: string): Promise<Result<Float32Array[], LlmError>>;
}

/** Dependencies of {@link createOpenAiEmbedder}. */
export type EmbedderDeps = {
  apiKey: string;
  baseUrl: string;
  model: string;
  dimensions: number;
  usdPerMtok: number;
  calls: Pick<LlmCallRepository, 'record'>;
  budget: Pick<BudgetGuard, 'status'>;
  /**
   * Purposes that may still run once the day's budget is spent: a check on a
   * reply the budget guard already allowed, which costs a tiny fraction of
   * that reply. Still recorded with its cost. Default: none.
   */
  pastBudget?: (purpose: string) => boolean;
  clock: Clock;
  logger: Logger;
  fetch?: typeof fetch;
  /** Give up after this long (default 15 s). */
  timeoutMs?: number;
};

const responseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative() }).optional(),
});

/**
 * An embedder for an OpenAI-compatible `/embeddings` endpoint. Refused once
 * the day's budget is spent (except purposes `pastBudget` lets through); every attempt lands in `llm_calls` (role
 * `embedding`) with its tokens and cost.
 */
export function createOpenAiEmbedder(deps: EmbedderDeps): Embedder {
  const doFetch = deps.fetch ?? fetch;
  return {
    model: deps.model,
    async embed(texts, purpose) {
      if (texts.length === 0) return ok([]);
      const s = deps.budget.status();
      if (s.spentUsd >= s.dailyUsd && deps.pastBudget?.(purpose) !== true)
        return err(llmError('budget_exceeded', 'the daily budget is spent', { retryable: false }));
      const started = deps.clock.nowMs();
      const record = (outcome: string, tokens: number, error?: string): void => {
        deps.calls.record({
          role: 'embedding',
          model: deps.model,
          purpose,
          attempt: 1,
          inputTokens: tokens,
          cachedTokens: 0,
          outputTokens: 0,
          costUsd: (tokens / 1_000_000) * deps.usdPerMtok,
          latencyMs: deps.clock.nowMs() - started,
          outcome,
          ...(error !== undefined ? { error } : {}),
        });
      };
      let res: Response;
      try {
        res = await doFetch(`${deps.baseUrl.replace(/\/+$/, '')}/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
          body: JSON.stringify({ model: deps.model, input: texts, dimensions: deps.dimensions }),
          signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000),
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        record('error', 0, message.slice(0, 200));
        return err(llmError('network', `embeddings: ${message}`, { retryable: true }));
      }
      if (!res.ok) {
        record('error', 0, `http ${String(res.status)}`);
        return err(
          llmError(
            res.status === 401 ? 'auth' : res.status === 429 ? 'rate_limited' : 'server',
            `embeddings: http ${String(res.status)}`,
            {
              status: res.status,
              retryable: res.status === 429 || res.status >= 500,
            },
          ),
        );
      }
      const parsed = responseSchema.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success || parsed.data.data.length !== texts.length) {
        record('invalid_response', parsed.success ? (parsed.data.usage?.prompt_tokens ?? 0) : 0);
        return err(
          llmError('invalid_response', 'embeddings: unexpected response', { retryable: false }),
        );
      }
      record('ok', parsed.data.usage?.prompt_tokens ?? 0);
      const out: Float32Array[] = [];
      for (const d of [...parsed.data.data].sort((a, b) => a.index - b.index))
        out.push(Float32Array.from(d.embedding));
      return ok(out);
    },
  };
}
