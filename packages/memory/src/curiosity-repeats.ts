/*
 * Repeat protection for her curiosities. One question can keep coming back reworded: each
 * research finds nothing, the curiosity is let go, and a slightly different wording of it is
 * asked and researched again. Researching one topic a lot is fine; asking the same thing over
 * and over is being stuck. A rewording of a recent question is allowed a couple of times (a new
 * angle may work); after that it is refused.
 */

/** Days back that her earlier questions count. */
export const CURIOSITY_REPEAT_DAYS = 7;
/** At or above this {@link questionOverlap} two questions ask the same thing. */
export const CURIOSITY_REPEAT_OVERLAP = 0.4;
/** Rewordings of one question allowed within {@link CURIOSITY_REPEAT_DAYS}, beside the first. */
export const CURIOSITY_REPEATS_ALLOWED = 2;

const STOP_WORDS = new Set(
  (
    'a an and are as at be but by for from has have i in is it its me my of on or our so that the ' +
    'their them this to us was we what when who why will with you your does did do there any ' +
    'anyone how only more than rather not where which whether would could can just one ones ' +
    'already real actually really versus against about'
  ).split(' '),
);

/** A word without its common English ending, so "pages" and "page" match. */
function stem(w: string): string {
  return w
    .replace(/ies$/, 'y')
    .replace(/(ing|ed)$/, '')
    .replace(/([^s])s$/, '$1');
}

/** The content words of a question (common endings removed), as {@link questionOverlap} compares them. */
export function questionWords(text: string): Set<string> {
  return wordsOf(text);
}

function wordsOf(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
      .map(stem),
  );
}

/**
 * How much two questions ask the same thing, 0 to 1: the share of the shorter one's content
 * words (common endings removed) that the other has too.
 */
export function questionOverlap(a: string, b: string): number {
  return wordsOverlap(wordsOf(a), wordsOf(b));
}

/** {@link questionOverlap} of two word sets already made with {@link questionWords}. */
export function wordsOverlap(x: ReadonlySet<string>, y: ReadonlySet<string>): number {
  const small = x.size <= y.size ? x : y;
  const big = small === x ? y : x;
  if (small.size < 2) return 0;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  return shared / small.size;
}

/** What {@link curiosityRepeat} decides about a new question. */
export type CuriosityRepeat = {
  /** Her recent questions that ask the same thing. */
  tries: number;
  /** Past the rewordings allowed: do not ask it again now. */
  refused: boolean;
  /** The plain reason, when refused. */
  reason?: string;
};

/**
 * Whether a new question repeats her recent ones (any status, created within
 * {@link CURIOSITY_REPEAT_DAYS}): the first asking and {@link CURIOSITY_REPEATS_ALLOWED}
 * rewordings pass, the next is refused.
 */
export function curiosityRepeat(
  question: string,
  recent: readonly { text: string; createdAt: string }[],
  nowMs: number,
): CuriosityRepeat {
  const since = nowMs - CURIOSITY_REPEAT_DAYS * 86_400_000;
  const tries = recent.filter(
    (r) =>
      Date.parse(r.createdAt) >= since &&
      questionOverlap(question, r.text) >= CURIOSITY_REPEAT_OVERLAP,
  ).length;
  if (tries <= CURIOSITY_REPEATS_ALLOWED) return { tries, refused: false };
  return {
    tries,
    refused: true,
    reason: `you already tried this question ${String(tries)} times in the last ${String(CURIOSITY_REPEAT_DAYS)} days without getting further: pick another angle or let it rest`,
  };
}

/** One question to group by {@link questionLoops}. */
export type LoopCandidate = {
  id: string;
  text: string;
  createdAt: string;
  /**
   * Questions group only with others of the same group key (e.g. the same privacy label), so a
   * group never joins what one audience may see with what another may not.
   */
  group: string;
};

/**
 * Her questions that ask the same thing again, for display: two questions of the same group key
 * are linked when they were asked within {@link CURIOSITY_REPEAT_DAYS} of each other and
 * {@link questionOverlap} is at least {@link CURIOSITY_REPEAT_OVERLAP}; linked questions form one
 * loop (transitively). Only loops of two or more come back, each with its members oldest first.
 */
export function questionLoops(items: readonly LoopCandidate[]): { memberIds: string[] }[] {
  const windowMs = CURIOSITY_REPEAT_DAYS * 86_400_000;
  const sorted = items
    .map((i) => ({ ...i, ms: Date.parse(i.createdAt), words: wordsOf(i.text) }))
    .filter((i) => Number.isFinite(i.ms))
    .sort((a, b) => a.ms - b.ms || a.id.localeCompare(b.id));
  const parent = sorted.map((_, n) => n);
  const find = (n: number): number => {
    let r = n;
    while (parent[r] !== r) r = parent[r] ?? r;
    let c = n;
    while (parent[c] !== r) {
      const next = parent[c] ?? r;
      parent[c] = r;
      c = next;
    }
    return r;
  };
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      if (b === undefined) continue;
      if (b.ms - a.ms > windowMs) break;
      if (a.group !== b.group) continue;
      if (wordsOverlap(a.words, b.words) >= CURIOSITY_REPEAT_OVERLAP) {
        const ra = find(i);
        const rb = find(j);
        if (ra !== rb) parent[rb] = ra;
      }
    }
  }
  const groups = new Map<number, string[]>();
  sorted.forEach((item, n) => {
    const r = find(n);
    const g = groups.get(r) ?? [];
    g.push(item.id);
    groups.set(r, g);
  });
  return [...groups.values()].filter((g) => g.length >= 2).map((memberIds) => ({ memberIds }));
}
