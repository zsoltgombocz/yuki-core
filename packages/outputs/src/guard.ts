import type { Clock } from '@yuki/kernel';
import type { PrivateTextSource } from '@yuki/memory';

/** Result of the output guard. */
export type GuardVerdict = { ok: true } | { ok: false; matchedIds: string[] };

/** The output guard. v1: the n-gram check. */
export interface OutputGuard {
  check(text: string): GuardVerdict;
}

/** Length of the n-grams compared (6 tokens). */
export const GUARD_NGRAM = 6;

/** Normalize to lower-case word tokens (letters and digits of any script). */
export function guardTokens(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t !== '');
}

function ngrams(tokens: string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) out.add(tokens.slice(i, i + n).join(' '));
  return out;
}

/**
 * The n-gram guard: a public output may not contain any 6-token sequence of a
 * live private memory or of a private message from the last `windowDays` days.
 */
export function createNgramGuard(deps: {
  source: PrivateTextSource;
  clock: Clock;
  windowDays?: number;
}): OutputGuard {
  const windowMs = (deps.windowDays ?? 30) * 86_400_000;
  return {
    check(text) {
      const out = ngrams(guardTokens(text), GUARD_NGRAM);
      if (out.size === 0) return { ok: true };
      const since = new Date(deps.clock.nowMs() - windowMs).toISOString();
      const matched: string[] = [];
      for (const item of deps.source.privateTexts(since)) {
        const tokens = guardTokens(item.text);
        for (let i = 0; i + GUARD_NGRAM <= tokens.length; i++) {
          if (out.has(tokens.slice(i, i + GUARD_NGRAM).join(' '))) {
            matched.push(item.id);
            break;
          }
        }
      }
      return matched.length === 0 ? { ok: true } : { ok: false, matchedIds: matched };
    },
  };
}
