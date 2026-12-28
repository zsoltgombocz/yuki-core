import type { Config, Logger } from '@yuki/kernel';
import type { SpeechSynthesizer, SpeechTranscriber } from '@yuki/llm';
import { createDeepgramTranscriber } from './stt-deepgram.js';
import { createRequestTranscriber } from './stt-openrouter.js';
import { createDashscopeSynth } from './tts-dashscope.js';
import { createDeepgramSynth, DEEPGRAM_TTS_RATES } from './tts-deepgram.js';
import { createRequestSynth } from './tts-openrouter.js';
import type { VoiceProviderDeps, VoiceSocketDeps } from './usage.js';
import type { AudioFormat, Transcriber, VoiceSynth } from './types.js';

/** The voice providers in use, and which vendor each is. */
export type VoiceProviders = {
  transcriber?: Transcriber;
  synth?: VoiceSynth;
  stt: 'deepgram' | 'openrouter' | 'off';
  tts: 'dashscope' | 'deepgram' | 'openrouter' | 'off';
  /** Her voice id at the chosen synthesizer. */
  voice: string;
  /** The format voice channels get (MP3 for `openrouter`, which speaks nothing else). */
  format: AudioFormat;
  /** Get the synthesizer ready for a reply (someone started speaking); a no-op where nothing helps. */
  warm: () => void;
};

/** Dependencies of {@link selectVoiceProviders}. */
export type SelectVoiceDeps = Omit<VoiceProviderDeps, 'logger'> &
  VoiceSocketDeps & {
    voice: Config['voice'];
    keys: { dashscope?: string | undefined; deepgram?: string | undefined };
    /** The request/response clients through the LLM provider (absent: that fallback is off). */
    openrouter: { synthesizer?: SpeechSynthesizer; transcriber?: SpeechTranscriber };
    logger: Logger;
  };

const has = (k: string | undefined): k is string => k !== undefined && k !== '';

/**
 * Pick the voice providers from the config: the streaming vendor when chosen
 * and its key is set, else the request/response client through the LLM
 * provider (a warning says why), else none.
 */
export function selectVoiceProviders(deps: SelectVoiceDeps): VoiceProviders {
  const v = deps.voice;
  const base: VoiceProviderDeps = {
    calls: deps.calls,
    budget: deps.budget,
    clock: deps.clock,
    logger: deps.logger,
    ...(deps.meter ? { meter: deps.meter } : {}),
  };
  const socket = deps.socket ? { socket: deps.socket } : {};
  const out: VoiceProviders = {
    stt: 'off',
    tts: 'off',
    voice: v.tts.voice ?? '',
    format: {
      encoding: v.output.encoding,
      sampleRate: v.output.sample_rate,
      channels: v.output.channels,
    },
    warm: () => undefined,
  };

  if (v.tts.enabled) {
    if (v.tts.provider === 'dashscope' && has(deps.keys.dashscope)) {
      const d = v.tts.dashscope;
      const ds = createDashscopeSynth({
        ...base,
        ...socket,
        apiKey: deps.keys.dashscope,
        url: d.url,
        workspace: d.workspace,
        model: d.model,
        language: d.language,
        usdPerMillionInput: d.usd_per_million_input_tokens,
        usdPerMillionOutput: d.usd_per_million_output_tokens,
        usdPer1kChars: d.usd_per_1k_chars,
      });
      out.synth = ds;
      out.warm = () => {
        ds.warm();
      };
      out.tts = 'dashscope';
      out.voice = d.voice;
    } else if (v.tts.provider === 'deepgram' && has(deps.keys.deepgram)) {
      const d = v.tts.deepgram;
      // Deepgram speaks mono 16-bit PCM at fixed rates: voice channels get that (converted there).
      const rate = (DEEPGRAM_TTS_RATES as readonly number[]).includes(v.output.sample_rate)
        ? v.output.sample_rate
        : 48_000;
      out.format = { encoding: 'pcm_s16le', sampleRate: rate, channels: 1 };
      const dg = createDeepgramSynth({
        ...base,
        ...socket,
        apiKey: deps.keys.deepgram,
        url: d.url,
        usdPer1kChars: d.usd_per_1k_chars,
        warmVoice: d.voice,
        warmFormat: out.format,
      });
      out.synth = dg;
      out.warm = () => {
        dg.warm();
      };
      out.tts = 'deepgram';
      out.voice = d.voice;
    } else {
      if (v.tts.provider === 'deepgram')
        deps.logger.warn(
          { env: v.stt.deepgram.api_key_env },
          'speech key not set: speaking through the LLM provider instead',
        );
      if (v.tts.provider === 'dashscope')
        deps.logger.warn(
          { env: v.tts.dashscope.api_key_env },
          'speech key not set: speaking through the LLM provider instead',
        );
      const s = deps.openrouter.synthesizer;
      if (s) {
        out.synth = createRequestSynth({
          budget: deps.budget,
          ...(deps.meter ? { meter: deps.meter } : {}),
          synthesizer: s,
          logger: deps.logger,
          usdPer1kChars: v.tts.usd_per_1k_chars,
        });
        out.tts = 'openrouter';
        out.format = { encoding: 'mp3', sampleRate: 24_000, channels: 1 };
      }
    }
  }

  if (v.stt.enabled) {
    if (v.stt.provider === 'deepgram' && has(deps.keys.deepgram)) {
      const d = v.stt.deepgram;
      out.transcriber = createDeepgramTranscriber({
        ...base,
        ...socket,
        apiKey: deps.keys.deepgram,
        url: d.url,
        model: d.model,
        eotThreshold: d.eot_threshold,
        eotTimeoutMs: d.eot_timeout_ms,
        usdPerMinute: d.usd_per_minute,
      });
      out.stt = 'deepgram';
    } else {
      if (v.stt.provider === 'deepgram')
        deps.logger.warn(
          { env: v.stt.deepgram.api_key_env },
          'listening key not set: transcribing through the LLM provider instead',
        );
      const t = deps.openrouter.transcriber;
      if (t) {
        out.transcriber = createRequestTranscriber({
          budget: deps.budget,
          ...(deps.meter ? { meter: deps.meter } : {}),
          transcriber: t,
          logger: deps.logger,
          usdPerMinute: v.stt.usd_per_minute,
          maxSeconds: v.stt.max_seconds,
        });
        out.stt = 'openrouter';
      }
    }
  }
  return out;
}
