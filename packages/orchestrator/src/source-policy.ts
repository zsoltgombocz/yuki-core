import type { Config } from '@yuki/kernel';
import type { PerceptSource } from './senses.js';

/** How one sense's input is handled before a turn starts and while it runs. */
export type SourcePolicy = {
  /** Messages of one person in one lane within this window become one turn. */
  aggregationWindowMs: number;
  /** Turns per person per minute that get an answer; null: no limit. */
  ratePerMinute: number | null;
  /** `per_clause`: a streamed reply is guarded clause by clause. */
  guardProfile: 'standard' | 'per_clause';
  /** `lean`: a smaller context for a fast spoken answer. */
  contextProfile: 'full' | 'lean';
  /**
   * The reply is streamed through the lane's act adapter as it is written
   * (checked clause by clause before anything leaves); otherwise it goes out whole.
   */
  stream: boolean;
};

/** Built-in policies per sense; the config overrides them key by key. */
const BUILT_IN: Partial<Record<PerceptSource, Partial<SourcePolicy>>> = {
  web_talk: { aggregationWindowMs: 300, stream: true },
  voice: {
    aggregationWindowMs: 0,
    guardProfile: 'per_clause',
    contextProfile: 'lean',
    stream: true,
  },
};

/**
 * The policy of a sense: the global aggregation window, no rate limit and no streaming,
 * then the built-in values for the sense, then the configured ones.
 */
export function policyFor(
  oc: Pick<Config['orchestrator'], 'aggregation_window_ms' | 'sources'>,
  source: PerceptSource,
): SourcePolicy {
  const built = BUILT_IN[source] ?? {};
  const cfg = oc.sources[source] ?? {};
  return {
    aggregationWindowMs:
      cfg.aggregation_window_ms ?? built.aggregationWindowMs ?? oc.aggregation_window_ms,
    ratePerMinute: cfg.rate_per_minute ?? built.ratePerMinute ?? null,
    guardProfile: cfg.guard_profile ?? built.guardProfile ?? 'standard',
    contextProfile: cfg.context_profile ?? built.contextProfile ?? 'full',
    stream: cfg.stream ?? built.stream ?? false,
  };
}
