/** Discord's message length limit. */
export const DISCORD_MAX_CHARS = 2000;

/**
 * Split text into chunks of at most `max` characters, preferring paragraph,
 * then line, then sentence, then word boundaries; hard-cuts only as a last resort.
 */
export function splitMessage(text: string, max = DISCORD_MAX_CHARS): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    const cut =
      lastBoundary(window, /\n\s*\n/g, max) ??
      lastBoundary(window, /\n/g, max) ??
      lastBoundary(window, /[.!?…](?:["')\]]*)\s+/g, max) ??
      lastBoundary(window, /\s+/g, max) ??
      max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== '') out.push(rest);
  return out;
}

/** End index (after the separator) of the last match that keeps the chunk ≤ max and non-trivial. */
function lastBoundary(window: string, re: RegExp, max: number): number | undefined {
  let best: number | undefined;
  for (const m of window.matchAll(re)) {
    const end = m.index + m[0].length;
    // the chunk itself is window[0, m.index); it must fit and not be tiny
    if (m.index <= max && m.index >= max * 0.3) best = end;
  }
  return best;
}
