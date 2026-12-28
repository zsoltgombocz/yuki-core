import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Clock, Config, Logger, Secrets } from '@yuki/kernel';
import {
  createSpeechSynthesizer,
  createSpeechTranscriber,
  type BudgetGuard,
  type SpeechSynthesizer,
  type SpeechTranscriber,
} from '@yuki/llm';
import type { LlmCallRepository } from '@yuki/memory';
import type { ActAdapter } from '@yuki/orchestrator';
import type { OutputGuard } from '@yuki/outputs';
import {
  DEFAULT_VOICE_STYLE,
  loadVoiceStyle,
  voiceInstructions,
  type VoiceStyle,
} from '@yuki/persona';
import type { EventFactory, EventPublisher } from '@yuki/events';
import {
  createEchoGuard,
  createVoiceAct,
  createVoiceListener,
  createVoiceMeter,
  createVoiceSink,
  selectVoiceProviders,
  speechFromSynth,
  type AudioPlayer,
  type VoiceListener,
  type VoiceMeter,
  type VoiceProviders,
  type VoiceSocketFactory,
} from '@yuki/voice';

/** Her voice as the daemon wires it. */
export type DaemonVoice = {
  /** The providers in use (`voice.stt.provider`, `voice.tts.provider`, with key fallback). */
  providers: VoiceProviders;
  /** The live meter of the current voice session; reset it when a call starts. */
  meter: VoiceMeter;
  /** The talk page's speech: the chosen vendor and voice, one piece at a time. */
  talkSpeech: SpeechSynthesizer | undefined;
  /** The talk page's transcription of a whole recording (through the LLM provider). */
  talkTranscriber: SpeechTranscriber | undefined;
  /** The act of voice lanes (`discord:voice:…`), when something can play audio. */
  act: ActAdapter | undefined;
  /** Her speaking style, read for each reply (an edit of `speech.yaml` counts at once). */
  style: () => VoiceStyle;
  /**
   * The ears of a voice front: each speaker's finished turn becomes a speech
   * message; speech start interrupts her in that lane and gets the mouth ready.
   */
  listener(deps: {
    bus: EventPublisher;
    events: EventFactory;
    interrupt: (lane: string) => void;
  }): VoiceListener | undefined;
};

/** Dependencies of {@link createDaemonVoice}. */
export type DaemonVoiceDeps = {
  config: Config;
  secrets: Secrets;
  calls: Pick<LlmCallRepository, 'record'>;
  budget: Pick<BudgetGuard, 'status'>;
  clock: Clock;
  logger: Logger;
  guard: OutputGuard | undefined;
  /** Plays audio into voice lanes (the voice front supplies it); absent: voice lanes are not spoken. */
  player?: AudioPlayer;
  /** HTTP client of the request/response voice (tests use a fake). */
  fetch?: typeof fetch;
  /** WebSocket factory of the streaming vendors (tests use a fake). */
  socket?: VoiceSocketFactory;
};

/**
 * Her voice: the request/response clients through the LLM provider (the
 * fallback, and the talk page's transcription), the streaming vendors when
 * chosen and keyed, one live session meter, the voice sink and act for voice
 * lanes, and the listener factory for a voice front.
 */
export function createDaemonVoice(deps: DaemonVoiceDeps): DaemonVoice {
  const { config, secrets, logger } = deps;
  const v = config.voice;
  // The LLM provider's voice needs its key; with the fake provider only a test's fake client speaks.
  const viaLlm = config.llm.provider !== 'fake' || deps.fetch !== undefined;
  const base = {
    apiKey: secrets.llmApiKey ?? '',
    baseUrl: config.llm.base_url,
    calls: deps.calls,
    budget: deps.budget,
    clock: deps.clock,
    logger,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  };
  const synthesizer =
    viaLlm && v.tts.enabled
      ? createSpeechSynthesizer({
          ...base,
          model: v.tts.model,
          voice: v.tts.voice,
          speed: v.tts.speed,
          usdPer1kChars: v.tts.usd_per_1k_chars,
          timeoutMs: v.tts.timeout_ms,
        })
      : undefined;
  const transcriber =
    viaLlm && v.stt.enabled
      ? createSpeechTranscriber({
          ...base,
          model: v.stt.model,
          language: v.stt.language,
          usdPerMinute: v.stt.usd_per_minute,
          timeoutMs: v.stt.timeout_ms,
        })
      : undefined;
  const meter = createVoiceMeter({
    capUsd: v.session_cap_usd,
    budget: deps.budget,
    clock: deps.clock,
  });
  const select = (m?: VoiceMeter): VoiceProviders =>
    selectVoiceProviders({
      voice: v,
      keys: { dashscope: secrets.dashscopeApiKey, deepgram: secrets.deepgramApiKey },
      openrouter: {
        ...(synthesizer ? { synthesizer } : {}),
        ...(transcriber ? { transcriber } : {}),
      },
      calls: deps.calls,
      budget: deps.budget,
      clock: deps.clock,
      logger,
      ...(m ? { meter: m } : {}),
      ...(deps.socket ? { socket: deps.socket } : {}),
    });
  const providers = select(meter);
  logger.info({ tts: providers.tts, stt: providers.stt }, 'voice providers');

  const style = (): VoiceStyle => {
    const s = loadVoiceStyle(config.paths.persona_dir);
    if (s.ok) return s.value;
    logger.warn({ code: s.error.code, error: s.error.message }, 'speech.yaml not used');
    return DEFAULT_VOICE_STYLE;
  };

  // The talk page speaks with the chosen vendor and voice too; a call's meter does not stop it
  // (the day's budget does).
  const talkSynth =
    providers.tts === 'dashscope' || providers.tts === 'deepgram' ? select().synth : undefined;
  const talkSpeech = talkSynth
    ? speechFromSynth(
        talkSynth,
        providers.voice,
        deps.budget,
        v.tts.speed,
        providers.tts === 'deepgram' ? 'wav' : 'mp3',
      )
    : synthesizer;

  let ack: { afterMs: number; clip: Uint8Array } | undefined;
  if (v.ack_after_ms !== null && v.ack_clip !== null) {
    const path = isAbsolute(v.ack_clip) ? v.ack_clip : join(config.paths.persona_dir, v.ack_clip);
    if (existsSync(path))
      ack = { afterMs: v.ack_after_ms, clip: new Uint8Array(readFileSync(path)) };
    else logger.warn({ path }, 'voice acknowledgement clip not found: off');
  }

  // Her own voice coming back through someone's microphone is told apart from their words.
  const echo = createEchoGuard({ clock: deps.clock });
  const synth = providers.synth;
  const act =
    synth && deps.player
      ? createVoiceAct({
          sink: createVoiceSink({
            synth,
            format: providers.format,
            play: deps.player,
            clock: deps.clock,
            logger,
            speed: v.tts.speed,
            charsPerSecond: v.chars_per_second,
            style: (mood) => voiceInstructions(style(), mood) ?? undefined,
            ...(ack ? { ack } : {}),
            onFirstAudio: (lane, ms) => {
              logger.info({ lane, first_audio_ms: ms }, 'voice reply started');
            },
            onClause: (lane, clause) => {
              echo.note(lane, clause);
            },
          }),
          voice: providers.voice,
          guard: deps.guard,
          firstChunkMinChars: v.first_chunk_min_chars,
        })
      : undefined;

  return {
    providers,
    meter,
    talkSpeech,
    talkTranscriber: transcriber,
    act,
    style,
    listener(l) {
      const t = providers.transcriber;
      if (!t) return undefined;
      return createVoiceListener({
        transcriber: t,
        bus: l.bus,
        events: l.events,
        logger,
        language: v.stt.language,
        interrupt: l.interrupt,
        echo,
        onSpeechStart: () => {
          providers.warm();
        },
      });
    },
  };
}
