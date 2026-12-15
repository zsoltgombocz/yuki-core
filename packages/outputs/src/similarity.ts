/** Lower-case, NFKC, collapsed whitespace: what "the same reply" means. */
export function normalizeReply(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** User-perceived characters (an emoji or a combined kaomoji glyph counts as one). */
function chars(s: string): string[] {
  return Array.from(graphemes.segment(s), (g) => g.segment);
}

function bigrams(s: string): Map<string, number> {
  const chars_ = chars(s);
  const out = new Map<string, number>();
  for (let i = 0; i + 1 < chars_.length; i++) {
    const g = `${chars_[i] ?? ''}${chars_[i + 1] ?? ''}`;
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/**
 * Similarity of two replies in [0, 1]: the Dice coefficient of their
 * character bigrams after {@link normalizeReply}. Kaomoji and punctuation
 * count, so the same face on the same words scores high.
 */
export function replySimilarity(a: string, b: string): number {
  const x = normalizeReply(a);
  const y = normalizeReply(b);
  if (x === y) return 1;
  if (chars(x).length < 2 || chars(y).length < 2) return 0;
  const bx = bigrams(x);
  const by = bigrams(y);
  let shared = 0;
  let total = 0;
  for (const n of bx.values()) total += n;
  for (const [g, n] of by) {
    total += n;
    shared += Math.min(n, bx.get(g) ?? 0);
  }
  return (2 * shared) / total;
}
