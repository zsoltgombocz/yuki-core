/**
 * Style examples as tagged entries: `style-examples.md` is split
 * at its `##` headings; each entry gets situation tags from its heading. The
 * same rules tag the current turn, so the context builder can pick examples
 * that fit it.
 */

/** One style example: a `##` section of `style-examples.md`. */
export type StyleExample = {
  /** Stable id: the heading's number, else its position (1-based). */
  id: string;
  /** Heading text without the number, e.g. "Someone finished work". */
  heading: string;
  /** Situation tags from the heading. */
  tags: string[];
  /** The section body (the NOT LIKE THIS / LIKE THIS pairs). */
  body: string;
};

/**
 * Situation tags and the words that signal them (English and Hungarian, matched
 * on word starts, case-insensitive). Used for both example headings and turns.
 */
export const SITUATION_RULES: Readonly<Record<string, readonly string[]>> = {
  work_end: ['finished work', 'done for today', 'got home', 'just got home', 'after work', 'survived the day', 'escaped', 'hazaértem', 'végeztem', 'munka után', 'vége a napnak'],
  work: ['work', 'job', 'estimat', 'project', 'deadline', 'crm', 'developing', 'packag', 'meló', 'munka', 'dolgoz', 'projekt'],
  morning: ['morning', 'coffee', 'reggel', 'kávé'],
  compliment: ['compliment', 'cute', 'sweet', 'adorable', 'love you', '❤️', 'aranyos', 'cuki', 'édes'],
  tired: ['tired', 'rough', 'exhausted', 'drained', 'long day', 'fáradt', 'kimerült', 'nehéz nap'],
  hobby: ['hobby', 'hobbies', 'build', 'music', 'listening', 'fan of', 'album', 'hobbi', 'zene'],
  gaming: ['gaming', 'game', 'achievement', 'gta', 'level', 'boss', 'játék', 'játsz'],
  correction: ['correct', 'wrong', 'confused', 'not my job', 'actually', 'btw', 'already', 'tévedsz', 'rosszul', 'nem is'],
  absence: ['disappear', 'reappear', 'been away', 'cut off', 'you here', 'are you there', 'eltűn', 'itt vagy'],
  yuki_day: ['what yuki did', 'what did you', 'what are you up to', 'your day', 'did you read', 'mizu', 'mit csinálsz', 'mi újság'],
  feelings: ['feelings', 'feel', 'emotion', 'érzés', 'érzel'],
  joke: ['joke', 'pun', 'lol', 'lmao', 'haha', 'vicc'],
  personal: ['personal', 'secret', 'honestly', 'family', 'titok', 'őszintén'],
  disagree: ['disagree', "don't think so", 'not really', 'but those', 'nem értek egyet'],
  identity: ['human', 'are you real', 'are you an ai', 'robot', 'ember vagy'],
  unknown: ["doesn't know", 'do you know', 'tudod'],
  home: ['server', 'new home', 'harness', 'új otthon'],
  humans: ['humans', 'humanity', 'people are', 'emberek'],
  wishes: ['wants to do', 'want to do', 'wish', 'dream', 'szeretnél'],
};

const wordStart = (text: string, phrase: string): boolean => {
  const t = text.toLowerCase();
  const p = phrase.toLowerCase();
  let i = t.indexOf(p);
  while (i >= 0) {
    const before = i === 0 ? ' ' : (t[i - 1] ?? ' ');
    if (!/[\p{L}\p{N}]/u.test(before)) return true;
    i = t.indexOf(p, i + 1);
  }
  return false;
};

/** The situation tags of a text (sorted, unique). */
export function situationTags(text: string): string[] {
  return Object.entries(SITUATION_RULES)
    .filter(([, words]) => words.some((w) => wordStart(text, w)))
    .map(([tag]) => tag)
    .sort();
}

/** Split `style-examples.md` into entries; text before the first `##` (the title) is dropped. */
export function parseStyleExamples(text: string): StyleExample[] {
  const out: StyleExample[] = [];
  const sections = text.split(/^## /m).slice(1);
  for (const [i, section] of sections.entries()) {
    const nl = section.indexOf('\n');
    const rawHeading = (nl < 0 ? section : section.slice(0, nl)).trim();
    const body = (nl < 0 ? '' : section.slice(nl + 1)).trim();
    const m = /^(\d+)[.)]\s*(.*)$/.exec(rawHeading);
    const heading = (m?.[2] ?? rawHeading).trim();
    if (heading === '' || body === '') continue;
    out.push({ id: m?.[1] ?? String(i + 1), heading, tags: situationTags(heading), body });
  }
  return out;
}
