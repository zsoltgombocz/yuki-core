import type { ChannelId } from '@yuki/kernel';
import { DEFAULT_PERSONA_NAME, situationTags, type StyleExample } from '@yuki/persona';

/** Picks the style examples of one turn. */
export interface StyleExampleSelector {
  /**
   * The examples for a turn in `lane`, best fit first: matching situation
   * tags count most, then lexical similarity (BM25) to the turn text. The set
   * differs from the lane's previous turn whenever there are more examples
   * than `count`. The same `turnKey` (a rebuild of the same turn) gets the
   * same set again.
   */
  select(lane: ChannelId, turnKey: string, turnText: string): StyleExample[];
}

const STOP = new Set([
  'the',
  'and',
  'you',
  'your',
  'that',
  'this',
  'with',
  'for',
  'are',
  'was',
  'but',
  'not',
  'like',
  'what',
  'them',
  'someone',
  'just',
  'have',
  'has',
  'its',
  "it's",
  'a',
  'an',
  'is',
  'to',
  'of',
  'in',
  'on',
  'it',
  'i',
  'me',
  'my',
  'so',
  'do',
  'be',
  'or',
  'at',
  'as',
  'az',
  'egy',
  'és',
  'hogy',
]);

/** Lowercase word tokens, stop words (and the persona's name) and 1–2 letter words dropped. */
export function exampleTokens(text: string, name = DEFAULT_PERSONA_NAME): string[] {
  const own = new Set(name.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []);
  return (text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).filter(
    (w) => w.length > 2 && !STOP.has(w) && !own.has(w),
  );
}

/**
 * Create a {@link StyleExampleSelector} over the parsed examples. A dialogue is
 * matched on its heading and the other person's lines (its `me:` lines are the
 * answer, not the situation); a pair on its heading and body.
 */
export function createStyleExampleSelector(
  examples: readonly StyleExample[],
  opts: { count: number; name?: string },
): StyleExampleSelector {
  const name = opts.name ?? DEFAULT_PERSONA_NAME;
  const docs = examples.map((e) =>
    exampleTokens(`${e.heading} ${e.format === 'dialogue' ? e.cue : e.body}`, name),
  );
  const avgLen = docs.reduce((s, d) => s + d.length, 0) / Math.max(docs.length, 1) || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = (w: string): number => {
    const n = df.get(w) ?? 0;
    return Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
  };
  const bm25 = (query: readonly string[], i: number): number => {
    const d = docs[i] ?? [];
    let s = 0;
    for (const w of new Set(query)) {
      const tf = d.filter((x) => x === w).length;
      if (tf === 0) continue;
      s += (idf(w) * tf * 2.2) / (tf + 1.2 * (1 - 0.75 + (0.75 * d.length) / avgLen));
    }
    return s;
  };
  const state = new Map<ChannelId, { key: string; ids: string[]; turns: number }>();
  const byId = new Map(examples.map((e) => [e.id, e]));
  const count = Math.min(opts.count, examples.length);

  return {
    select(lane, turnKey, turnText) {
      const st = state.get(lane);
      if (st?.key === turnKey) return st.ids.flatMap((id) => byId.get(id) ?? []);
      const turns = (st?.turns ?? -1) + 1;
      const tags = new Set(situationTags(turnText, name));
      const query = exampleTokens(turnText, name);
      const lexical = examples.map((_, i) => bm25(query, i));
      const best = Math.max(...lexical, Number.EPSILON);
      const n = examples.length;
      // Ties (often: nothing matches) are broken by an order that rotates with every turn.
      // The start also depends on the turn text, so fresh lanes do not all begin with the same set.
      let h = 0;
      for (const ch of turnText) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 1_000_003;
      const rotation = (turns * count + h) % Math.max(n, 1);
      const ranked = examples
        .map((e, i) => ({
          e,
          score: 2 * e.tags.filter((t) => tags.has(t)).length + (lexical[i] ?? 0) / best,
          tie: (i - rotation + n) % n,
        }))
        .sort((a, b) => b.score - a.score || a.tie - b.tie)
        .map((x) => x.e);
      const pick = ranked.slice(0, count);
      const last = st?.ids;
      if (
        last !== undefined &&
        n > count &&
        pick.length === last.length &&
        pick.every((e) => last.includes(e.id))
      ) {
        const next = ranked.find((e) => !pick.includes(e));
        if (next) pick[pick.length - 1] = next;
      }
      state.set(lane, { key: turnKey, ids: pick.map((e) => e.id), turns });
      return pick;
    },
  };
}
