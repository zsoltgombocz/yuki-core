import type { SpeechSynthesizer } from '@yuki/llm';
import type { Logger } from '@yuki/kernel';
import { createAsyncQueue } from './async-queue.js';
import { mayStart, type VoiceProviderDeps } from './usage.js';
import type { SynthSession, VoiceSynth } from './types.js';

/** Dependencies of {@link createRequestSynth}. */
export type RequestSynthDeps = Pick<VoiceProviderDeps, 'budget' | 'meter'> & {
  /** The request/response synthesizer (records its own cost in `llm_calls`; its voice is configured there). */
  synthesizer: SpeechSynthesizer;
  logger: Logger;
  /** Estimated USD per 1,000 characters, for the live meter only. */
  usdPer1kChars: number;
  purpose?: string;
};

/**
 * The fallback mouth: a request/response synthesizer behind the streaming
 * interface. Each clause is one request, started as soon as the clause arrives
 * (so the next is made while one plays); the audio comes out in clause order.
 * It speaks MP3 only.
 */
export function createRequestSynth(deps: RequestSynthDeps): VoiceSynth {
  const perChar = deps.usdPer1kChars / 1000;
  return {
    stream(opts): SynthSession {
      const audio = createAsyncQueue<Uint8Array>();
      if (!mayStart(deps) || opts.signal?.aborted === true || opts.format.encoding !== 'mp3') {
        if (opts.format.encoding !== 'mp3')
          deps.logger.warn({ provider: 'openrouter' }, 'request speech is MP3 only');
        audio.close();
        return { pushText: () => undefined, end: () => undefined, audio };
      }
      const pieces: Promise<Uint8Array | undefined>[] = [];
      let ended = false;
      let draining = false;
      const stopped = (): boolean => opts.signal?.aborted === true || deps.meter?.stopped() != null;
      const drain = async (): Promise<void> => {
        if (draining) return;
        draining = true;
        try {
          for (;;) {
            if (stopped()) break;
            const next = pieces.shift();
            if (next === undefined) {
              if (ended) break;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              continue;
            }
            const bytes = await next;
            if (stopped()) break;
            if (bytes) audio.push(bytes);
          }
        } finally {
          unsubscribe?.();
          opts.signal?.removeEventListener('abort', poke);
          audio.close();
        }
      };
      let wake: (() => void) | undefined;
      const poke = (): void => {
        const w = wake;
        wake = undefined;
        w?.();
      };
      opts.signal?.addEventListener('abort', poke, { once: true });
      const unsubscribe = deps.meter?.onStop(poke);
      void drain();
      return {
        audio,
        pushText(clause) {
          const t = clause.trim();
          if (ended || t === '' || stopped()) return;
          const estimate = t.length * perChar;
          if (deps.meter && !deps.meter.charge(estimate)) return;
          pieces.push(
            deps.synthesizer
              .speak(t, deps.purpose ?? 'voice_tts', {
                ...(opts.style !== undefined ? { instructions: opts.style } : {}),
                ...(opts.signal ? { signal: opts.signal } : {}),
              })
              .then((r) => {
                deps.meter?.settle(estimate);
                if (r.ok) return r.value.audio;
                deps.logger.warn(
                  { provider: 'openrouter', code: r.error.code },
                  'voice synthesis failed',
                );
                return undefined;
              }),
          );
          poke();
        },
        end() {
          ended = true;
          poke();
        },
      };
    },
  };
}
