import { z } from 'zod';
import { MOODS, STAGE_AMBIENTS, STAGE_GESTURES } from '@yuki/persona';

/** Where a conversation with her stands, as an avatar shows it. */
export const STAGE_STATES = ['idle', 'listening', 'thinking', 'speaking', 'settling'] as const;
/** A conversation state. */
export type StageState = (typeof STAGE_STATES)[number];

/** What she is doing inside a state (`reading` while a web tool runs). */
export const STAGE_ACTIVITIES = ['reading'] as const;
/** An activity. */
export type StageActivity = (typeof STAGE_ACTIVITIES)[number];

/** Mouth shapes for lip-sync (VRM visemes). */
export const STAGE_VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh', 'sil'] as const;

const utteranceId = z.string().min(1).max(64);

/**
 * One signal to an avatar renderer. The core says what a moment means; the renderer decides
 * how it looks. Signals never carry what was said in another conversation.
 */
export const stageSignalSchema = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('state'),
    state: z.enum(STAGE_STATES),
    activity: z.enum(STAGE_ACTIVITIES).optional(),
  }),
  z.strictObject({
    t: z.literal('mood'),
    mood: z.enum(MOODS),
    /** 0–1; the renderer fades it back to the baseline over time. */
    intensity: z.number().min(0).max(1),
    /** The expression code added to the reply, when there was one. */
    expression: z.string().max(40).optional(),
  }),
  z.strictObject({
    t: z.literal('gesture'),
    name: z.enum(STAGE_GESTURES),
    utteranceId,
    /** When in the utterance the gesture peaks, in ms from its start. */
    at_ms: z.number().int().min(0),
  }),
  z.strictObject({
    t: z.literal('speech_start'),
    utteranceId,
    /** How long the utterance lasts; estimated from the text while there is no voice. */
    durationMs: z.number().int().min(0),
    /** `text`: no audio, the renderer moves the mouth along a subtitle. */
    audio: z.enum(['text', 'tts']),
  }),
  z.strictObject({
    t: z.literal('viseme'),
    utteranceId,
    at_ms: z.number().int().min(0),
    viseme: z.enum(STAGE_VISEMES),
    weight: z.number().min(0).max(1),
  }),
  z.strictObject({ t: z.literal('speech_end'), utteranceId }),
  z.strictObject({
    t: z.literal('ambient'),
    behavior: z.enum(STAGE_AMBIENTS),
    active: z.boolean(),
  }),
]);
/** One signal to an avatar renderer. */
export type StageSignal = z.infer<typeof stageSignalSchema>;

/** A signal as it goes out: numbered per hub, with its time. */
export const stageEventSchema = z.strictObject({
  seq: z.number().int().min(0),
  at: z.iso.datetime({ offset: true }),
  signal: stageSignalSchema,
});
/** A signal as it goes out. */
export type StageEvent = z.infer<typeof stageEventSchema>;
