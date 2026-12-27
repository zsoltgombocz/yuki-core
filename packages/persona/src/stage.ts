import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { MOODS, type Mood } from './mood.js';

/** File name of the avatar's body language inside the persona directory. */
export const STAGE_FILE = 'stage.yaml';

/**
 * Facial expressions every avatar is expected to blend (VRM preset names plus common custom
 * ones). A profile may name any other expression its model carries (see {@link stageFaceName}).
 */
export const STAGE_FACES = [
  'happy',
  'angry',
  'sad',
  'relaxed',
  'surprised',
  'smug',
  'halfLidded',
  'pout',
  'blush',
  'browRaise',
] as const;
/** A facial expression every avatar is expected to have. */
export type StageFace = (typeof STAGE_FACES)[number];

/** The name of any expression of the avatar model (a preset or one of the model's own). */
export const stageFaceName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w .-]+$/, 'letters, digits, space, dot, dash or underscore');

/** Expression weights by name (0–1), blended together. */
export type StageFaces = Record<string, number>;

/** Body postures a renderer knows. */
export const STAGE_POSTURES = [
  'neutral',
  'open',
  'lean_in',
  'hand_on_hip',
  'head_tilt',
  'chin_on_finger',
  'look_away',
  'arms_crossed',
  'slumped',
  'shoulders_up',
  'hands_up',
  'sagging',
] as const;
/** A body posture. */
export type StagePosture = (typeof STAGE_POSTURES)[number];

/** Gestures a renderer knows. */
export const STAGE_GESTURES = [
  'nod',
  'head_shake',
  'tilt',
  'wave',
  'shrug',
  'dismiss',
  'point',
  'hair_flip',
  'eye_roll',
  'cheer',
  'tease',
] as const;
/** A gesture. */
export type StageGesture = (typeof STAGE_GESTURES)[number];

/**
 * Background behaviors when nobody talks to her. Emitted so far: `sleep` (quiet hours),
 * `reading` (a background job reads the web) and `writing` (a background job writes a note).
 */
export const STAGE_AMBIENTS = [
  'sleep',
  'pondering',
  'new_thought',
  'reading',
  'writing',
  'bored',
] as const;
/** A background behavior. */
export type StageAmbient = (typeof STAGE_AMBIENTS)[number];

const weight = z.number().min(0).max(1);
const clipName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\w .-]+$/, 'letters, digits, space, dot, dash or underscore');
const tempo = z.number().min(0.25).max(2);
/** The most clips one background behavior may name (the page picks one of them). */
export const STAGE_CLIPS_MAX = 16;
/** One clip name, or a list the page picks from. */
const clipChoice = z.union([clipName, z.array(clipName).min(1).max(STAGE_CLIPS_MAX)]);
const faces = z.record(stageFaceName, weight);

const moodLookSchema = z.strictObject({
  /** Facial expression weights (0–1) blended together, by the model's expression names. */
  face: faces.default({}),
  posture: z.enum(STAGE_POSTURES).default('neutral'),
  /** Speed of breathing, sway and gestures; 1 is an ordinary avatar. */
  tempo: tempo.default(1),
});
/** How one mood looks. */
export type StageMoodLook = z.infer<typeof moodLookSchema>;

const gestureSchema = z.strictObject({
  /** Chance that a fitting sentence gets this gesture. */
  probability: weight,
  /** Seconds before the same gesture may come again. */
  cooldown_seconds: z.number().min(0).max(3600).default(20),
});

/** Schema of `persona/stage.yaml`: every section optional; what is left out keeps the default. */
export const stageFileSchema = z.strictObject({
  baseline: z
    .strictObject({
      face: faces.optional(),
      posture: z.enum(STAGE_POSTURES).optional(),
      tempo: tempo.optional(),
      /** Seconds between blinks: a random value in this range. */
      blink_seconds: z
        .tuple([z.number().min(0.5).max(30), z.number().min(0.5).max(30)])
        .refine(([a, b]) => a <= b, 'the first number must not be larger than the second')
        .optional(),
      /** Overall gesture frequency (0 never, 1 every fitting sentence that a gesture allows). */
      gesture_rate: weight.optional(),
      /** Minutes for a mood to fade back to the baseline. */
      mood_fade_minutes: z.number().min(0.5).max(120).optional(),
    })
    .optional(),
  moods: z.partialRecord(z.enum(MOODS), moodLookSchema).optional(),
  gestures: z.partialRecord(z.enum(STAGE_GESTURES), gestureSchema).optional(),
  ambient: z.partialRecord(z.enum(STAGE_AMBIENTS), z.boolean()).optional(),
  /**
   * The animation clip of the avatar model played for a background behavior (e.g.
   * `reading: Reading`), or a list the page picks from (at most 16); the page draws a
   * built-in pose when the model has no such clip.
   */
  clips: z.partialRecord(z.enum(STAGE_AMBIENTS), clipChoice).optional(),
  /** Sleep on the page during quiet hours. */
  sleep: z.boolean().optional(),
});

/** The resolved body language: the defaults with `stage.yaml` over them. */
export type StageProfile = {
  baseline: {
    face: StageFaces;
    posture: StagePosture;
    tempo: number;
    blink_seconds: [number, number];
    gesture_rate: number;
    mood_fade_minutes: number;
  };
  moods: Record<Mood, StageMoodLook>;
  gestures: Record<StageGesture, { probability: number; cooldown_seconds: number }>;
  ambient: Record<StageAmbient, boolean>;
  /** Animation clip names by background behavior: one, or a list to pick from. */
  clips: Partial<Record<StageAmbient, string | string[]>>;
  sleep: boolean;
};

const look = (
  face: Partial<Record<StageFace, number>>,
  posture: StagePosture,
  t: number,
): StageMoodLook => ({ face, posture, tempo: t });

/**
 * The built-in body language: a lazy, smug baseline (slow tempo, half-lidded eyes, few
 * gestures) and one look per mood.
 */
export const DEFAULT_STAGE_PROFILE: StageProfile = {
  baseline: {
    face: { smug: 0.3, halfLidded: 0.3 },
    posture: 'neutral',
    tempo: 0.8,
    blink_seconds: [2, 6],
    gesture_rate: 0.4,
    mood_fade_minutes: 5,
  },
  moods: {
    happy: look({ happy: 0.7 }, 'open', 1),
    funny: look({ happy: 0.5, halfLidded: 0.2 }, 'lean_in', 1),
    joking: look({ happy: 0.5, halfLidded: 0.2 }, 'lean_in', 1),
    playful: look({ smug: 0.7, browRaise: 0.4 }, 'hand_on_hip', 0.8),
    teasing: look({ smug: 0.8, browRaise: 0.5 }, 'head_tilt', 0.8),
    excited: look({ happy: 1, surprised: 0.3 }, 'shoulders_up', 1.4),
    curious: look({ surprised: 0.3, browRaise: 0.5 }, 'lean_in', 1),
    thinking: look({ relaxed: 0.3 }, 'chin_on_finger', 0.7),
    shy: look({ blush: 0.8, happy: 0.3 }, 'look_away', 0.7),
    pout: look({ pout: 0.9 }, 'arms_crossed', 1),
    sad: look({ sad: 0.6 }, 'sagging', 0.6),
    panic: look({ surprised: 0.8 }, 'hands_up', 1.6),
    sleepy: look({ halfLidded: 0.9, relaxed: 0.5 }, 'slumped', 0.5),
    calm: look({ relaxed: 0.5 }, 'neutral', 0.7),
  },
  gestures: {
    nod: { probability: 0.5, cooldown_seconds: 15 },
    head_shake: { probability: 0.5, cooldown_seconds: 15 },
    tilt: { probability: 0.4, cooldown_seconds: 20 },
    wave: { probability: 0.8, cooldown_seconds: 60 },
    shrug: { probability: 0.5, cooldown_seconds: 30 },
    dismiss: { probability: 0.3, cooldown_seconds: 40 },
    point: { probability: 0.3, cooldown_seconds: 40 },
    hair_flip: { probability: 0.3, cooldown_seconds: 90 },
    eye_roll: { probability: 0.3, cooldown_seconds: 60 },
    cheer: { probability: 0.4, cooldown_seconds: 60 },
    tease: { probability: 0.3, cooldown_seconds: 45 },
  },
  ambient: {
    sleep: true,
    pondering: true,
    new_thought: true,
    reading: true,
    writing: true,
    bored: true,
  },
  clips: { reading: 'Reading', writing: 'Writing' },
  sleep: true,
};

/** Why `stage.yaml` could not be loaded. */
export type StageError = AppError<'stage_invalid'>;

/** The defaults with a parsed `stage.yaml` over them. */
export function resolveStageProfile(file: z.infer<typeof stageFileSchema>): StageProfile {
  const d = DEFAULT_STAGE_PROFILE;
  const b = file.baseline ?? {};
  return {
    baseline: {
      face: b.face ?? d.baseline.face,
      posture: b.posture ?? d.baseline.posture,
      tempo: b.tempo ?? d.baseline.tempo,
      blink_seconds: b.blink_seconds ?? d.baseline.blink_seconds,
      gesture_rate: b.gesture_rate ?? d.baseline.gesture_rate,
      mood_fade_minutes: b.mood_fade_minutes ?? d.baseline.mood_fade_minutes,
    },
    moods: { ...d.moods, ...file.moods },
    gestures: { ...d.gestures, ...file.gestures },
    ambient: { ...d.ambient, ...file.ambient },
    clips: { ...d.clips, ...file.clips },
    sleep: file.sleep ?? d.sleep,
  };
}

/**
 * Read `stage.yaml` from the persona directory: the built-in defaults when it does not exist,
 * an error when it exists but is invalid (unknown mood, face, posture or gesture, a weight
 * outside 0–1).
 */
export function loadStageProfile(dir: string): Result<StageProfile, StageError> {
  const path = join(dir, STAGE_FILE);
  if (!existsSync(path)) return ok(DEFAULT_STAGE_PROFILE);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8')) ?? {};
  } catch (e) {
    return err({
      code: 'stage_invalid',
      message: `${STAGE_FILE}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = stageFileSchema.safeParse(raw);
  if (!r.success)
    return err({
      code: 'stage_invalid',
      message: `${STAGE_FILE}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    });
  return ok(resolveStageProfile(r.data));
}
