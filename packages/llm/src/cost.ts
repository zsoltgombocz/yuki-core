import type { Config } from '@yuki/kernel';
import type { Usage } from './types.js';

/** Price table keyed by model. */
export type PriceTable = Config['llm']['prices'];

/**
 * Cost in USD from the price table, or `undefined` when the model has no
 * price. Cached input tokens use the cached price when given.
 */
export function priceCost(prices: PriceTable, model: string, usage: Usage): number | undefined {
  const p = prices[model];
  if (!p) return undefined;
  const cached = Math.min(usage.cachedInputTokens, usage.inputTokens);
  const fresh = usage.inputTokens - cached;
  return (
    (fresh * p.input_per_mtok +
      cached * (p.cached_input_per_mtok ?? p.input_per_mtok) +
      usage.outputTokens * p.output_per_mtok) /
    1_000_000
  );
}
