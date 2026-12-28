import type { SpeechTranscriber } from '@yuki/llm';
import type { Logger } from '@yuki/kernel';
import type { VoiceMeter } from './meter.js';
import { mayStart, pcmSeconds, type VoiceProviderDeps } from './usage.js';
import { concatBytes, pcmToWav } from './wav.js';
import type { Transcriber, TranscriberSession } from './types.js';

/** Dependencies of {@link createRequestTranscriber}. */
export type RequestTranscriberDeps = Pick<VoiceProviderDeps, 'budget' | 'meter'> & {
  /** The request/response transcriber (records its own cost in `llm_calls`). */
  transcriber: SpeechTranscriber;
  logger: Logger;
  /** USD per minute, for the live meter only (the recorded cost is the transcriber's). */
  usdPerMinute: number;
  /** Longest recording sent at once (seconds; default 60). Later audio is dropped. */
  maxSeconds?: number;
  purpose?: string;
};

/**
 * The fallback ears: a request/response transcriber behind the streaming
 * interface. Audio is collected and transcribed when the session ends (the
 * caller decides when a turn ends, e.g. by silence); then one final transcript
 * and an end of turn. Raw PCM is sent as WAV; raw Opus packets cannot be sent.
 */
export function createRequestTranscriber(deps: RequestTranscriberDeps): Transcriber {
  const maxSeconds = deps.maxSeconds ?? 60;
  return {
    start(opts): TranscriberSession {
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      let done = false;
      const allowed = mayStart(deps);
      if (!allowed) deps.logger.warn({ provider: 'openrouter' }, 'voice listening refused: budget');
      const meter: VoiceMeter | undefined = deps.meter;
      return {
        push(chunk) {
          if (done || !allowed) return;
          const sec = pcmSeconds(opts.format, bytes + chunk.length);
          if (sec !== undefined && sec > maxSeconds) return;
          chunks.push(chunk);
          bytes += chunk.length;
        },
        async end() {
          if (done || !allowed) return;
          done = true;
          if (bytes === 0) return;
          const f = opts.format;
          if (f.encoding === 'opus') {
            deps.logger.warn(
              { provider: 'openrouter' },
              'raw Opus cannot be transcribed by request; use pcm_s16le',
            );
            return;
          }
          const joined = concatBytes(chunks);
          const audio = f.encoding === 'pcm_s16le' ? pcmToWav(joined, f) : joined;
          const sec = pcmSeconds(f, bytes) ?? 0;
          const estimate = (sec / 60) * deps.usdPerMinute;
          if (meter && !meter.charge(estimate)) return;
          const r = await deps.transcriber.transcribe(
            audio,
            f.encoding === 'pcm_s16le' ? 'wav' : 'mp3',
            deps.purpose ?? 'voice_stt',
          );
          meter?.settle(estimate);
          if (!r.ok) {
            deps.logger.warn(
              { provider: 'openrouter', code: r.error.code },
              'voice transcription failed',
            );
            return;
          }
          if (r.value.text !== '')
            opts.onFinal({ text: r.value.text, startMs: 0, endMs: Math.round(sec * 1000) });
          opts.onEndOfTurn?.();
        },
        abort() {
          done = true;
          chunks.length = 0;
        },
      };
    },
  };
}
