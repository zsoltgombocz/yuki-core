import type { Clock } from '@yuki/kernel';

/**
 * Tells her own voice coming back through someone's microphone (their speakers,
 * no headphones) from what they say: what she said in a lane lately is kept for
 * a short while, and heard words that are mostly hers are her echo.
 */
export interface EchoGuard {
  /** She is saying this in the lane (a clause sent to her voice). */
  note(lane: string, text: string): void;
  /** Whether these heard words are mostly what she said there lately. */
  isEcho(lane: string, heard: string): boolean;
}

/** Words of a text, lower case, letters and digits only. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter((w) => w !== '');
}

/** Create the {@link EchoGuard}. */
export function createEchoGuard(deps: {
  clock: Clock;
  /** How long what she said counts (default 20 s: her audio plus the way back). */
  windowMs?: number;
  /** Share of heard words that must be hers (default 0.6). */
  ratio?: number;
}): EchoGuard {
  const windowMs = deps.windowMs ?? 20_000;
  const ratio = deps.ratio ?? 0.6;
  const said = new Map<string, { words: string[]; at: number }[]>();
  const recent = (lane: string): Set<string> => {
    const now = deps.clock.nowMs();
    const kept = (said.get(lane) ?? []).filter((e) => now - e.at <= windowMs);
    said.set(lane, kept);
    return new Set(kept.flatMap((e) => e.words));
  };
  return {
    note(lane, text) {
      const words = wordsOf(text);
      if (words.length === 0) return;
      const list = said.get(lane) ?? [];
      list.push({ words, at: deps.clock.nowMs() });
      said.set(lane, list.slice(-40));
    },
    isEcho(lane, heard) {
      const words = wordsOf(heard);
      if (words.length === 0) return false;
      const hers = recent(lane);
      if (hers.size === 0) return false;
      const matched = words.filter((w) => hers.has(w)).length;
      return matched / words.length >= ratio;
    },
  };
}
