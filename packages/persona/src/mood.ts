/** Allowed moods. */
export const MOODS = [
  'happy',
  'funny',
  'playful',
  'joking',
  'excited',
  'teasing',
  'curious',
  'thinking',
  'shy',
  'pout',
  'sad',
  'panic',
  'sleepy',
  'calm',
] as const;
/** A mood. */
export type Mood = (typeof MOODS)[number];

/** A reply with its optional mood. */
export type ParsedReply = { text: string; mood?: Mood };

/** A leading tag line; `<mood: x>` (angle brackets, seen from Qwen) counts too. */
const TAG_LINE = /^\s*[[<]\s*mood\s*:\s*([^\]>\n]*)[\]>]\s*(?:\n|$)/i;
/** A closed `[mood: …]` or `<mood: …>` anywhere. */
const CLOSED_TAG = /[[<]\s*mood\s*:[^\]>\n]*[\]>]/gi;
/** An unclosed `[mood:` or `<mood:` up to the end of its line. */
const OPEN_TAG = /[[<]\s*mood\s*:[^\n]*/gi;
/** A line holding only a bracketed mood word, e.g. `[teasing` or `[calm]`. */
const BARE_MOOD_LINE = new RegExp(`^[ \\t]*[[<]\\s*(?:${MOODS.join('|')})\\s*[\\]>]?[ \\t]*(?:\\n|$)`, 'gim');

/**
 * Remove stray mood-tag fragments from anywhere in a reply: closed
 * tags, unclosed `[mood:` pieces to the end of their line, and lines holding
 * only a bracketed mood word. Runs on every reply, whatever the model's mood mode.
 */
export function stripMoodFragments(text: string): string {
  return text
    .replace(CLOSED_TAG, '')
    .replace(OPEN_TAG, '')
    .replace(BARE_MOOD_LINE, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Strip a leading `[mood: x]` line. A valid mood is attached; a malformed or
 * unknown tag is removed but ignored; a missing tag is not an error. Stray
 * mood fragments anywhere else are removed too ({@link stripMoodFragments}).
 */
export function parseMoodTag(raw: string): ParsedReply {
  const m = TAG_LINE.exec(raw);
  if (!m) return { text: stripMoodFragments(raw) };
  const text = stripMoodFragments(raw.slice(m[0].length));
  const mood = (m[1] ?? '').trim().toLowerCase();
  return (MOODS as readonly string[]).includes(mood) ? { text, mood: mood as Mood } : { text };
}

/** True for one of {@link MOODS}. */
export function isMood(value: string): value is Mood {
  return (MOODS as readonly string[]).includes(value);
}

/**
 * Remove the mood-tag instructions from a rules file, for a model whose mood is
 * classified afterwards (`mood_mode: post_classify`): every `##`
 * section that mentions `[mood:` is left out.
 */
export function withoutMoodInstructions(rules: string): string {
  const parts = rules.split(/(?=^## )/m);
  return parts
    .filter((p) => !/\[\s*mood\s*:/i.test(p) || !p.startsWith('## '))
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/**
 * The mood-tag output format, injected into the core layer by code only for a
 * chat model with `mood_mode: inline`. A `post_classify` model
 * never sees it: its mood comes from the classifier. The mood list is
 * {@link MOODS}, so the instruction and the parser cannot drift apart.
 */
export function moodFormatInstruction(): string {
  return [
    '## Output format',
    '',
    'You may begin a reply with one mood tag on its own line:',
    '',
    '[mood: X]',
    '',
    `X is exactly one of: ${MOODS.join(', ')}.`,
    '',
    'Mood tags are optional; you do not need one in every message. They express your current conversational mood, not the topic.',
  ].join('\n');
}
