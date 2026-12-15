/**
 * Statement-level union for merges of facts and threads: a
 * merge keeps every distinct statement; a statement may be dropped only as an
 * exact or near-exact duplicate of one that is kept.
 */

/** Dice similarity of normalized statements at or above which they are near-exact duplicates. */
export const NEAR_EXACT_THRESHOLD = 0.9;

/** A statement left out of a merge, and why. */
export type DroppedStatement = {
  statement: string;
  /** The kept statement it duplicates. */
  duplicateOf: string;
  reason: 'exact' | 'near_exact';
  similarity: number;
};

const NEGATIONS = new Set([
  'not',
  'no',
  'never',
  "n't",
  'nem',
  'sem',
  'soha',
  'sosem',
  'semmi',
  'ne',
  'nincs',
  'nincsen',
]);

/** Split memory content into statements: lines (bullets stripped), then sentences. */
export function splitStatements(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•–]|\d+[.)])\s+/, '').trim())
    .flatMap((l) => l.split(/(?<=[.!?…])\s+(?=\S)/))
    .map((s) => s.trim())
    .filter((s) => normalize(s) !== '');
}

/** Lowercase, punctuation-free, single-spaced form used for comparison. */
export function normalize(s: string): string {
  return s
    .normalize('NFC')
    .toLowerCase()
    .replace(/n't\b/g, " n't")
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const bigrams = (s: string): Map<string, number> => {
  const chars = Array.from(s); // code points, so accented letters stay one unit
  const m = new Map<string, number>();
  for (let i = 0; i < chars.length - 1; i++) {
    const g = `${chars[i] ?? ''}${chars[i + 1] ?? ''}`;
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
};

/** Dice coefficient of the character bigrams of two normalized strings. */
export function dice(a: string, b: string): number {
  if (a === b) return 1;
  const x = bigrams(a);
  const y = bigrams(b);
  let inter = 0;
  let total = 0;
  for (const n of x.values()) total += n;
  for (const n of y.values()) total += n;
  for (const [g, n] of x) inter += Math.min(n, y.get(g) ?? 0);
  return total === 0 ? 0 : (2 * inter) / total;
}

const numbers = (s: string): string => (s.match(/\p{N}+/gu) ?? []).join(' ');
const negations = (s: string): string =>
  s
    .split(' ')
    .filter((w) => NEGATIONS.has(w))
    .sort()
    .join(' ');

/**
 * Whether `a` duplicates `b`: equal after normalization, or near-exact
 * (similarity ≥ {@link NEAR_EXACT_THRESHOLD}) with the same numbers and the
 * same negations, so "born 1990" and "born 1991", or "likes" and "doesn't
 * like", always stay distinct.
 */
export function duplicateOf(
  a: string,
  b: string,
): { reason: 'exact' | 'near_exact'; similarity: number } | undefined {
  const x = normalize(a);
  const y = normalize(b);
  if (x === y) return { reason: 'exact', similarity: 1 };
  if (numbers(x) !== numbers(y) || negations(x) !== negations(y)) return undefined;
  const sim = dice(x, y);
  return sim >= NEAR_EXACT_THRESHOLD
    ? { reason: 'near_exact', similarity: Math.round(sim * 1000) / 1000 }
    : undefined;
}

/** The union of the statements of several contents, in first-seen order, duplicates recorded. */
export function unionStatements(contents: readonly string[]): {
  statements: string[];
  dropped: DroppedStatement[];
} {
  const statements: string[] = [];
  const dropped: DroppedStatement[] = [];
  for (const s of contents.flatMap(splitStatements)) {
    let dup: DroppedStatement | undefined;
    for (const k of statements) {
      const d = duplicateOf(s, k);
      if (d) {
        dup = { statement: s, duplicateOf: k, ...d };
        break;
      }
    }
    if (dup) dropped.push(dup);
    else statements.push(s);
  }
  return { statements, dropped };
}

/**
 * Check a merged content against its inputs: every input statement must be in
 * the merged content, exactly or as a near-exact duplicate.
 */
export function checkMerge(
  inputs: readonly string[],
  merged: string,
): { lost: string[]; dropped: DroppedStatement[] } {
  const kept = splitStatements(merged);
  const lost: string[] = [];
  const dropped: DroppedStatement[] = [];
  for (const s of inputs.flatMap(splitStatements)) {
    let best: DroppedStatement | undefined;
    for (const k of kept) {
      const d = duplicateOf(s, k);
      if (d && (best === undefined || d.similarity > best.similarity))
        best = { statement: s, duplicateOf: k, ...d };
    }
    if (!best) lost.push(s);
    else if (best.reason === 'near_exact' || s.trim() !== best.duplicateOf.trim()) {
      if (!dropped.some((x) => x.statement === s)) dropped.push(best);
    }
  }
  return { lost, dropped };
}
