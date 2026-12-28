/**
 * @packageDocumentation
 * Streaming voice: {@link Transcriber} (ears), {@link VoiceSynth} (mouth) and
 * the {@link VoiceSink} that speaks a reply clause by clause. The core writes
 * every word; voice only hears and speaks.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/voice' as const;

export * from './types.js';
