import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { MOODS, type Mood } from './mood.js';

/** File name of her speaking style inside the persona directory (optional). */
export const SPEECH_STYLE_FILE = 'speech.yaml';

/** Longest style line sent with a piece of speech. */
const MAX_LINE = 300;

/** How she sounds: a base style for every line, and one line per mood over it. */
export type VoiceStyle = {
  /** Her voice in general (e.g. "soft-spoken, unhurried"), or null. */
  base: string | null;
  /** The tone for each mood of a reply. */
  moods: Record<Mood, string>;
};

/**
 * The built-in tone of each mood: neutral descriptions of delivery, not of a character, so any
 * persona can use them; `speech.yaml` replaces any of them.
 */
export const DEFAULT_MOOD_TONES: Record<Mood, string> = {
  happy: 'Warm and bright, smiling while speaking.',
  funny: 'Amused, close to laughing, light rhythm.',
  playful: 'Playful and bouncy, a little sing-song.',
  joking: 'Dry, deadpan delivery with a hint of a grin.',
  excited: 'Energetic and quick, rising pitch, eager.',
  teasing: 'Teasing and smug, a knowing half-smile, slightly drawn-out words.',
  curious: 'Curious and interested, questioning lilt.',
  thinking: 'Thoughtful and slower, small pauses as if weighing words.',
  shy: 'Shy and soft, a little hesitant, quieter.',
  pout: 'Sulky and pouting, short clipped words.',
  sad: 'Quiet and slow, gentle and a little low.',
  panic: 'Flustered and fast, breathless, words tumbling out.',
  sleepy: 'Sleepy and drowsy, slow and soft, almost yawning.',
  calm: 'Calm and even, relaxed and unhurried.',
};

export const DEFAULT_VOICE_STYLE: VoiceStyle = { base: null, moods: { ...DEFAULT_MOOD_TONES } };

const line = z.string().trim().min(1).max(MAX_LINE);
const voiceFileSchema = z.strictObject({
  base: line.nullable().optional(),
  moods: z.partialRecord(z.enum(MOODS), line).optional(),
});

/** Why `speech.yaml` could not be used. */
export type VoiceStyleError = AppError & { code: 'voice_invalid' };

/**
 * Her speaking style: the built-in mood tones with `speech.yaml` over them (`base` and any of the
 * moods). Without the file, the built-in tones and no base.
 */
export function loadVoiceStyle(dir: string): Result<VoiceStyle, VoiceStyleError> {
  const path = join(dir, SPEECH_STYLE_FILE);
  if (!existsSync(path)) return ok(DEFAULT_VOICE_STYLE);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8')) ?? {};
  } catch (e) {
    return err({
      code: 'voice_invalid',
      message: `${SPEECH_STYLE_FILE}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = voiceFileSchema.safeParse(raw);
  if (!r.success)
    return err({
      code: 'voice_invalid',
      message: `${SPEECH_STYLE_FILE}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    });
  return ok({
    base: r.data.base ?? null,
    moods: { ...DEFAULT_MOOD_TONES, ...r.data.moods },
  });
}

/**
 * The style line for one piece of speech: the base style, then the reply's mood tone (unknown or
 * no mood: the base alone), or null when there is nothing to say.
 */
export function voiceInstructions(style: VoiceStyle, mood: string | null | undefined): string | null {
  const tone = mood !== null && mood !== undefined && mood in style.moods ? style.moods[mood as Mood] : null;
  const parts = [style.base, tone].filter((p): p is string => p !== null && p !== '');
  return parts.length > 0 ? parts.join(' ') : null;
}
