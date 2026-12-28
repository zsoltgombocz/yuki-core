/**
 * @packageDocumentation
 * Streaming voice: {@link Transcriber} (ears), {@link VoiceSynth} (mouth) and
 * the {@link VoiceSink} that speaks a reply clause by clause. The core writes
 * every word; voice only hears and speaks.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/voice' as const;

export * from './types.js';
export * from './async-queue.js';
export * from './socket.js';
export * from './meter.js';
export * from './usage.js';
export * from './wav.js';
export * from './stt-deepgram.js';
export * from './stt-openrouter.js';
export * from './tts-dashscope.js';
export * from './tts-deepgram.js';
export * from './tts-openrouter.js';
export * from './sink.js';
export * from './act.js';
export * from './listener.js';
export * from './echo.js';
export * from './select.js';
export * from './speech.js';
