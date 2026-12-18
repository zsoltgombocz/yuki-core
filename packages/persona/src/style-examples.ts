/**
 * Style examples as tagged entries: `style-examples.md` is split
 * at its `##` headings; each entry gets situation tags from its heading (and,
 * in a dialogue, from the other person's lines). The same rules tag the
 * current turn, so the context builder can pick examples that fit it.
 *
 * Two formats, per section: "NOT LIKE THIS / LIKE THIS" pairs, or a short
 * dialogue of `them:` and `me:` lines (`me:` is the persona). A section is
 * always used whole.
 */

/** One style example: a `##` section of `style-examples.md`. */
export type StyleExample = {
  /** Stable id: the heading's number, else its position (1-based). */
  id: string;
  /** Heading text without the number, e.g. "Someone finished work". */
  heading: string;
  /** Situation tags from the heading (and the `them:` lines of a dialogue). */
  tags: string[];
  /** The section body: NOT LIKE THIS / LIKE THIS pairs, or `them:` / `me:` lines. */
  body: string;
  /** `dialogue` when the body is `them:` / `me:` lines, else `pairs`. */
  format: 'pairs' | 'dialogue';
  /** What the other person says in a dialogue (empty for pairs): what a turn is matched against. */
  cue: string;
};

/** A dialogue line: `them:` (the other person) or `me:` (the persona), any case. */
const SPEAKER = /^\s*(them|me)\s*:\s?(.*)$/i;

/** The lines of a body that are not blank. */
const lines = (body: string): string[] =>
  body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');

/** A dialogue: every non-blank line starts with `them:` or `me:`. */
const isDialogue = (body: string): boolean => {
  const ls = lines(body);
  return ls.length > 0 && ls.every((l) => SPEAKER.test(l));
};

/** The `them:` lines of a dialogue, joined. */
const cueOf = (body: string): string =>
  lines(body)
    .flatMap((l) => {
      const m = SPEAKER.exec(l);
      return m?.[1]?.toLowerCase() === 'them' ? [m[2] ?? ''] : [];
    })
    .join('\n');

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
  self_day: ['what {name} did', 'what did you', 'what are you up to', 'your day', 'did you read', 'mizu', 'mit csinálsz', 'mi újság'],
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

/** The name a persona has when its `character.md` names none. */
export const DEFAULT_PERSONA_NAME = 'Yuki';

/**
 * The situation tags of a text (sorted, unique). `{name}` in a rule stands for
 * the persona's name.
 */
export function situationTags(text: string, name = DEFAULT_PERSONA_NAME): string[] {
  return Object.entries(SITUATION_RULES)
    .filter(([, words]) => words.some((w) => wordStart(text, w.replace('{name}', name))))
    .map(([tag]) => tag)
    .sort();
}

/**
 * Split `style-examples.md` into entries; text before the first `##` (the title) is dropped.
 * `name` is the persona's name, for the situation tags that mention it.
 */
export function parseStyleExamples(text: string, name = DEFAULT_PERSONA_NAME): StyleExample[] {
  const out: StyleExample[] = [];
  const sections = text.split(/^## /m).slice(1);
  for (const [i, section] of sections.entries()) {
    const nl = section.indexOf('\n');
    const rawHeading = (nl < 0 ? section : section.slice(0, nl)).trim();
    const body = (nl < 0 ? '' : section.slice(nl + 1)).trim();
    const m = /^(\d+)[.)]\s*(.*)$/.exec(rawHeading);
    const heading = (m?.[2] ?? rawHeading).trim();
    if (heading === '' || body === '') continue;
    const dialogue = isDialogue(body);
    const cue = dialogue ? cueOf(body) : '';
    out.push({
      id: m?.[1] ?? String(i + 1),
      heading,
      tags: situationTags(`${heading}\n${cue}`, name),
      body,
      format: dialogue ? 'dialogue' : 'pairs',
      cue,
    });
  }
  return out;
}

/**
 * What is wrong with a `style-examples.md`, for `persona check` and web edits:
 * no sections, an empty section, or a section that is neither format. A
 * section counts as a dialogue once one line starts with `them:` or `me:`;
 * then every line must, and at least one must be `me:`. Empty means usable.
 */
export function styleExampleProblems(text: string): string[] {
  const problems: string[] = [];
  const sections = text.split(/^## /m).slice(1);
  if (sections.length === 0)
    return ['style-examples.md: no examples (each example is a "## title" section)'];
  for (const section of sections) {
    const nl = section.indexOf('\n');
    const heading = (nl < 0 ? section : section.slice(0, nl)).trim();
    const body = nl < 0 ? '' : section.slice(nl + 1);
    const where = `style-examples.md, "## ${heading}"`;
    const ls = lines(body);
    if (ls.length === 0) {
      problems.push(`${where}: empty section`);
      continue;
    }
    const speakers = ls.map((l) => SPEAKER.exec(l)?.[1]?.toLowerCase());
    if (speakers.every((x) => x === undefined)) {
      if (!/LIKE THIS/i.test(body))
        problems.push(
          `${where}: neither a dialogue ("them:" / "me:" lines) nor NOT LIKE THIS / LIKE THIS pairs`,
        );
      continue;
    }
    const stray = ls.find((_, i) => speakers[i] === undefined);
    if (stray !== undefined)
      problems.push(`${where}: in a dialogue every line starts with "them:" or "me:" (not: ${stray.slice(0, 60)})`);
    if (!speakers.includes('me')) problems.push(`${where}: no "me:" line`);
  }
  return problems;
}
