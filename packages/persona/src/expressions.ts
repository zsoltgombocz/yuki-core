import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { MOODS, type Mood } from './mood.js';

/** File name of the expression pools inside the persona directory. */
export const EXPRESSIONS_FILE = 'expressions.yaml';

const poolSchema = z.strictObject({
  probability: z.number().min(0).max(1),
  expressions: z.array(z.string().trim().min(1).max(40)).min(1),
});
/** Per-mode overrides (not used yet): either field may be set. */
const overrideSchema = z.strictObject({
  probability: z.number().min(0).max(1).optional(),
  expressions: z.array(z.string().trim().min(1).max(40)).min(1).optional(),
});
const moodKey = z.enum(MOODS);

/** Schema of `persona/expressions.yaml`. */
export const expressionsFileSchema = z.strictObject({
  moods: z.partialRecord(moodKey, poolSchema),
  modes: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.partialRecord(moodKey, overrideSchema)).optional(),
});

/** One mood's pool. */
export type ExpressionPool = z.infer<typeof poolSchema>;
/** The loaded pools, by mood. */
export type ExpressionPools = Partial<Record<Mood, ExpressionPool>>;

/** Why the pools could not be loaded. */
export type ExpressionsError = AppError<'expressions_invalid'>;

/**
 * Read `expressions.yaml` from the persona directory. `undefined` when the
 * file does not exist (the feature is then off); an error when it
 * exists but is invalid (unknown mood, empty pool, probability outside 0–1).
 */
export function loadExpressions(
  dir: string,
): Result<ExpressionPools | undefined, ExpressionsError> {
  const path = join(dir, EXPRESSIONS_FILE);
  if (!existsSync(path)) return ok(undefined);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return err({
      code: 'expressions_invalid',
      message: `${EXPRESSIONS_FILE}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = expressionsFileSchema.safeParse(raw);
  if (!r.success)
    return err({
      code: 'expressions_invalid',
      message: `${EXPRESSIONS_FILE}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    });
  return ok(r.data.moods);
}

/**
 * The pools of each persona mode in `expressions.yaml` (`modes.<mode>.<mood>`):
 * the base pools with that mode's probability or expressions over them.
 * Empty when the file or its `modes` is absent or invalid.
 */
export function loadExpressionModes(dir: string): Record<string, ExpressionPools> {
  const path = join(dir, EXPRESSIONS_FILE);
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  const r = expressionsFileSchema.safeParse(raw);
  if (!r.success) return {};
  const out: Record<string, ExpressionPools> = {};
  for (const [mode, overrides] of Object.entries(r.data.modes ?? {})) {
    const pools: ExpressionPools = { ...r.data.moods };
    for (const [mood, o] of Object.entries(overrides) as [Mood, z.infer<typeof overrideSchema>][]) {
      const base = pools[mood];
      const probability = o.probability ?? base?.probability;
      const expressions = o.expressions ?? base?.expressions;
      if (probability !== undefined && expressions !== undefined) pools[mood] = { probability, expressions };
    }
    out[mode] = pools;
  }
  return out;
}

/** The core-layer instruction for chat models when expressions are on. */
export function noExpressionsInstruction(): string {
  return [
    '## Emoji and kaomoji',
    'Write your messages without any emoji or kaomoji, whatever older notes above say: they are added to your message separately, matching your mood.',
  ].join('\n');
}

// Pictographic emoji with their modifiers: variation selectors, skin tones, joiners, tags, keycaps.
const EMOJI =
  /(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\u{FE0E}|\u{FE0F}|\p{Emoji_Modifier}|[\u{E0020}-\u{E007F}]|\u{20E3}|\u{200D}(?:\p{Extended_Pictographic}|\p{Regional_Indicator}))*/gu;
// Characters that make a bracketed group a face rather than words.
const FACE =
  '‿ω▽´`＾^◕°・ᴗ︿﹏╥≧≦￣ヘεДロ△∀ゝ¬͜͡ʖ˘･з⁄〃ﾟ•̯̀́ο＿_ᵕˊˋ꒳≖ಠ益ᗜ◡ᴥ●◉⊙ʘ°□▿∇ㅅ╹ᐛ⌒∩';
const ARMS = '_ﾉノ٩۶╰╯ヽ┐┌⊂⊃っづ\\\\/¯σΣ*:･ﾟ✧☆★~♪♡♥ﾍ〜ヾo';
const FACE_SET = new Set(Array.from(FACE));
const KAOMOJI = new RegExp(
  `[${ARMS}]{0,4}[(（]([^()（）\\n]{1,24})[)）][${ARMS}]{0,6}`,
  'gu',
);
const ASCII_FACES = /(?<=^|\s)(?::\)|:-\)|:D|:-D|;\)|;-\)|:P|:-P|:p|\^\^|\^_\^|xD|XD)(?=$|\s|[.,!?])/gu;

/** True when the bracketed content looks like a face, not words. */
function isFace(inner: string): boolean {
  if (/[A-Za-zÀ-ž]{3,}/u.test(inner)) return false;
  for (const ch of inner) if (FACE_SET.has(ch)) return true;
  return /[\p{Script=Katakana}\p{Script=Hiragana}]/u.test(inner) && !/\p{L}{3,}/u.test(inner);
}

/**
 * Remove emoji and kaomoji from a chat reply: pictographic emoji,
 * bracketed faces with optional arms, every pool expression, and a few ASCII
 * faces. Spacing is tidied. If nothing would be left, the text is returned as
 * written.
 */
export function stripExpressions(text: string, pools?: ExpressionPools): string {
  let out = text;
  const listed = Object.values(pools ?? {})
    .flatMap((p) => p.expressions)
    .sort((a, b) => b.length - a.length);
  for (const e of listed) out = out.split(e).join(' ');
  out = out.replace(KAOMOJI, (m: string, inner: string) => (isFace(inner) ? ' ' : m));
  out = out.replace(EMOJI, ' ').replace(ASCII_FACES, ' ');
  out = out
    .split('\n')
    .map((l) => l.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([.,!?])/g, '$1').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return out === '' ? text : out;
}

/** The outcome of {@link chooseExpression}. */
export type ExpressionChoice = {
  /** The chosen expression, or undefined when none is added. */
  value?: string;
  /** Pool entries skipped because they were used in the recent messages. */
  skippedRecent: number;
};

/**
 * Pick at most one expression for a reply's mood: with the
 * mood's probability, from its pool, skipping the ones in `recent` (the
 * expressions of the lane's last messages). No mood, no pool, a miss on the
 * probability or an exhausted pool give none.
 */
export function chooseExpression(input: {
  pools: ExpressionPools;
  mood: string | undefined;
  recent: readonly string[];
  random: () => number;
}): ExpressionChoice {
  const pool = input.mood === undefined ? undefined : input.pools[input.mood as Mood];
  if (!pool) return { skippedRecent: 0 };
  if (input.random() >= pool.probability) return { skippedRecent: 0 };
  const used = new Set(input.recent);
  const fresh = pool.expressions.filter((e) => !used.has(e));
  const skippedRecent = pool.expressions.length - fresh.length;
  const value = fresh[Math.floor(input.random() * fresh.length)];
  return value === undefined ? { skippedRecent } : { value, skippedRecent };
}

/** Put an expression at the start or the end of a reply, separated by a space. */
export function placeExpression(text: string, expression: string, position: 'start' | 'end'): string {
  return position === 'start' ? `${expression} ${text}` : `${text} ${expression}`;
}
