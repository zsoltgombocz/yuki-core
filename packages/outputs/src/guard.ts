import type { Clock } from '@yuki/kernel';
import type { PrivateTextSource } from '@yuki/memory';

/** Which check held an output. */
export type GuardLayer = 'ngram' | 'semantic';

/** Result of the output guard. */
export type GuardVerdict = { ok: true } | { ok: false; matchedIds: string[]; layer?: GuardLayer };

/** The output guard: every public output passes it before delivery. */
export interface OutputGuard {
  check(text: string): GuardVerdict | Promise<GuardVerdict>;
}

/** A guard that answers at once (the n-gram check). */
export interface SyncOutputGuard extends OutputGuard {
  check(text: string): GuardVerdict;
}

/**
 * Several guards as one: each runs in order and the first that holds the
 * output decides (the cheap n-gram check first).
 */
export function combineGuards(...guards: readonly OutputGuard[]): OutputGuard {
  return {
    async check(text) {
      for (const g of guards) {
        const v = await g.check(text);
        if (!v.ok) return v;
      }
      return { ok: true };
    },
  };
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
}): SyncOutputGuard {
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
      return matched.length === 0
        ? { ok: true }
        : { ok: false, matchedIds: matched, layer: 'ngram' };
    },
  };
}
