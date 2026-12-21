import type { Result } from '@yuki/kernel';
import type { GuardVerdict, OutputGuard } from './guard.js';

/** A private memory close in meaning to a piece of the output. */
export type PrivateHit = { id: string; similarity: number };

/** Most pieces of one output that are compared (long outputs keep their first sentences). */
export const SEMANTIC_MAX_PIECES = 12;

/** Pieces shorter than this many words carry too little meaning to compare. */
const MIN_PIECE_WORDS = 4;

/**
 * The pieces of an output that are compared: each sentence or line of at
 * least four words, and the whole text when it has more than one. A private
 * fact retold in one sentence of a longer reply is found by that sentence.
 */
export function semanticPieces(text: string): string[] {
  const whole = text.trim();
  if (whole === '') return [];
  const pieces = whole
    .split(/(?<=[.!?…])\s+|\n+/u)
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/u).filter((w) => w !== '').length >= MIN_PIECE_WORDS);
  const unique = [...new Set(pieces)].slice(0, SEMANTIC_MAX_PIECES);
  if (unique.length === 1 && unique[0] === whole) return unique;
  return whole.split(/\s+/u).length >= MIN_PIECE_WORDS ? [whole, ...unique] : unique;
}

/**
 * The meaning check of the output guard: a public output whose sentences are
 * close in meaning to a private memory is held, so a private fact retold in
 * other words does not leave either. The word-sequence check runs first and
 * stays the baseline.
 *
 * It needs the embeddings endpoint. When that fails (down, no budget), the
 * output passes this check and `onError` is told: the word-sequence check has
 * already run, and holding every public reply while an outside service is down
 * would silence her.
 */
export function createSemanticGuard(deps: {
  /** Vectors for the texts, in order. */
  embed: (texts: readonly string[]) => Promise<Result<Float32Array[], { message: string }>>;
  /** Private memories at or above `minSimilarity` to the vector, best first. */
  searchPrivate: (vector: Float32Array, minSimilarity: number) => PrivateHit[];
  /** Similarity (0-1) at which a piece counts as retelling a private memory. */
  threshold: number;
  onError?: (message: string) => void;
}): OutputGuard {
  return {
    async check(text): Promise<GuardVerdict> {
      const pieces = semanticPieces(text);
      if (pieces.length === 0) return { ok: true };
      const vectors = await deps.embed(pieces);
      if (!vectors.ok) {
        deps.onError?.(vectors.error.message);
        return { ok: true };
      }
      const matched = new Set<string>();
      for (const v of vectors.value) {
        for (const hit of deps.searchPrivate(v, deps.threshold)) matched.add(hit.id);
      }
      return matched.size === 0
        ? { ok: true }
        : { ok: false, matchedIds: [...matched], layer: 'semantic' };
    },
  };
}
