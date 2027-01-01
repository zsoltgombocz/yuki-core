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
  const x = wordsOf(a);
  const y = wordsOf(b);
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
