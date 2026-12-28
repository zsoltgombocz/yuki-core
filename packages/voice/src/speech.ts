import { err, ok } from '@yuki/kernel';
import { llmError, type BudgetGuard, type SpeechSynthesizer } from '@yuki/llm';
import { concatBytes } from './wav.js';
import type { VoiceSynth } from './types.js';

/**
 * A streaming synthesizer as a request/response one (one piece of text, whole
 * MP3 back): the talk page's speech route then speaks with the same vendor and
 * voice as the voice channels.
 */
export function speechFromSynth(
  synth: VoiceSynth,
  voice: string,
  budget: Pick<BudgetGuard, 'status'>,
  speed?: number,
): SpeechSynthesizer {
  return {
    async speak(text, _purpose, opts = {}) {
      const b = budget.status();
      if (b.spentUsd >= b.dailyUsd)
        return err(llmError('budget_exceeded', 'the daily budget is spent', { retryable: false }));
      const s = synth.stream({
        voice,
        format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
        ...(speed !== undefined ? { speed } : {}),
        ...(opts.instructions ? { style: opts.instructions } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      s.pushText(text);
      s.end();
      const chunks: Uint8Array[] = [];
      for await (const c of s.audio) chunks.push(c);
      if (opts.signal?.aborted === true)
        return err(llmError('network', 'speech: aborted', { retryable: true }));
      const audio = concatBytes(chunks);
      if (audio.length === 0)
        return err(llmError('server', 'speech: no audio', { retryable: true }));
      return ok({ audio, mediaType: 'audio/mpeg' });
    },
  };
}
