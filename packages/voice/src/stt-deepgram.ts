import { z } from 'zod';
import { nodeSocketFactory, SOCKET_OPEN, type VoiceSocket } from './socket.js';
import {
  mayStart,
  pcmSeconds,
  recordUse,
  type VoiceProviderDeps,
  type VoiceSocketDeps,
} from './usage.js';
import type { AudioFormat, Transcriber, TranscriberSession } from './types.js';

/** Dependencies of {@link createDeepgramTranscriber}. */
export type DeepgramTranscriberDeps = VoiceProviderDeps &
  VoiceSocketDeps & {
    apiKey: string;
    /** The Flux streaming endpoint (`wss://api.deepgram.com/v2/listen`). */
    url: string;
    /** `flux-general-en` (English) or `flux-general-multi` (takes a language hint). */
    model: string;
    /** Confidence needed to end a turn (0.5–1). */
    eotThreshold: number;
    /** Silence after which a turn ends anyway (ms). */
    eotTimeoutMs: number;
    /** USD per minute of audio streamed (Deepgram bills per second). */
    usdPerMinute: number;
    /** `purpose` in `llm_calls` (default `voice_stt`). */
    purpose?: string;
    /** Audio held while the socket opens, at most (bytes; default 320 KB ≈ 10 s of 16 kHz PCM). */
    maxPendingBytes?: number;
  };

const turnInfoSchema = z.looseObject({
  type: z.string(),
  event: z.string().optional(),
  transcript: z.string().optional(),
  audio_window_start: z.number().optional(),
  audio_window_end: z.number().optional(),
  description: z.string().optional(),
});

/** Deepgram's name of an encoding; undefined when the audio is self-describing (MP3). */
function encodingParam(f: AudioFormat): string | undefined {
  if (f.encoding === 'pcm_s16le') return 'linear16';
  if (f.encoding === 'opus') return 'opus';
  return undefined;
}

/**
 * Streaming speech to text with Deepgram Flux over a WebSocket: words while
 * someone speaks, a final transcript and an end of turn when they finish (the
 * model decides, no fixed silence). Audio time is metered live and recorded
 * per finished turn (Deepgram bills streamed seconds, silence included).
 */
export function createDeepgramTranscriber(deps: DeepgramTranscriberDeps): Transcriber {
  const open = deps.socket ?? nodeSocketFactory;
  const purpose = deps.purpose ?? 'voice_stt';
  const usdPerSecond = deps.usdPerMinute / 60;
  const maxPending = deps.maxPendingBytes ?? 320_000;
  const log = deps.logger;

  return {
    start(opts): TranscriberSession {
      const dead: TranscriberSession = {
        push: () => undefined,
        end: () => Promise.resolve(),
        abort: () => undefined,
      };
      if (!mayStart(deps)) {
        log.warn({ provider: 'deepgram' }, 'voice listening refused: budget or session cap');
        return dead;
      }
      const params = new URLSearchParams({ model: deps.model });
      const enc = encodingParam(opts.format);
      if (enc !== undefined) {
        params.set('encoding', enc);
        params.set('sample_rate', String(opts.format.sampleRate));
      }
      params.set('eot_threshold', String(deps.eotThreshold));
      params.set('eot_timeout_ms', String(deps.eotTimeoutMs));
      const lang = opts.language ?? null;
      if (lang !== null && deps.model.includes('multi')) params.set('language_hint', lang);

      const started = deps.clock.nowMs();
      let ws: VoiceSocket;
      try {
        ws = open(`${deps.url}?${params.toString()}`, { authorization: `Token ${deps.apiKey}` });
      } catch (e) {
        log.warn({ provider: 'deepgram', err: e }, 'voice listening could not connect');
        return dead;
      }
      let finished = false;
      /** `end()` is under way: its own close is expected. */
      let ending = false;
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      /** Seconds of audio streamed and not yet recorded, and what they cost live. */
      let unrecordedSec = 0;
      let lastPushMs: number | undefined;
      let lastUpdate = '';
      let lastWindow = { start: 0, end: 0 };
      let closed!: () => void;
      const closedP = new Promise<void>((resolve) => {
        closed = resolve;
      });

      const recordSegment = (outcome: string, error?: string): void => {
        if (unrecordedSec <= 0 && outcome === 'ok') return;
        const usd = unrecordedSec * usdPerSecond;
        recordUse(
          deps,
          {
            role: 'stt',
            model: `deepgram/${deps.model}`,
            purpose,
            inputTokens: Math.round(unrecordedSec),
            outputTokens: 0,
            costUsd: usd,
            latencyMs: deps.clock.nowMs() - started,
            outcome,
            ...(error !== undefined ? { error } : {}),
          },
          usd,
        );
        unrecordedSec = 0;
      };
      const stopListening = deps.meter?.onStop((why) => {
        log.warn({ provider: 'deepgram', why }, 'voice listening stopped by the meter');
        session.abort();
      });
      const finalize = (): void => {
        stopListening?.();
        recordSegment('ok');
      };

      ws.addEventListener('open', () => {
        for (const c of pending) ws.send(c);
        pending = [];
        pendingBytes = 0;
      });
      ws.addEventListener('message', (e) => {
        if (finished || typeof e.data !== 'string') return;
        let raw: unknown;
        try {
          raw = JSON.parse(e.data);
        } catch {
          return;
        }
        const m = turnInfoSchema.safeParse(raw);
        if (!m.success) return;
        const msg = m.data;
        if (msg.type === 'Error' || msg.type === 'FatalError') {
          log.warn(
            { provider: 'deepgram', description: (msg.description ?? '').slice(0, 200) },
            'voice listening error',
          );
          return;
        }
        if (msg.type !== 'TurnInfo') return;
        const text = (msg.transcript ?? '').trim();
        lastWindow = { start: msg.audio_window_start ?? 0, end: msg.audio_window_end ?? 0 };
        if (msg.event === 'EndOfTurn') {
          lastUpdate = '';
          if (text !== '')
            opts.onFinal({
              text,
              startMs: Math.round(lastWindow.start * 1000),
              endMs: Math.round(lastWindow.end * 1000),
            });
          recordSegment('ok');
          opts.onEndOfTurn?.();
          return;
        }
        // StartOfTurn, Update, EagerEndOfTurn, TurnResumed: words still coming.
        if (text !== '') {
          lastUpdate = text;
          opts.onPartial?.(text);
        }
      });
      ws.addEventListener('error', (e) => {
        if (!finished) log.warn({ provider: 'deepgram', err: e }, 'voice listening socket error');
      });
      ws.addEventListener('close', () => {
        closed();
        if (finished || ending) return;
        // Closed by the server (an idle stream, a network drop): the session is over. The words
        // heard so far are handed on, and the caller opens a new session for the next audio.
        finished = true;
        log.warn({ provider: 'deepgram' }, 'voice listening socket closed by the server');
        if (lastUpdate !== '') {
          opts.onFinal({
            text: lastUpdate,
            startMs: Math.round(lastWindow.start * 1000),
            endMs: Math.round(lastWindow.end * 1000),
          });
          lastUpdate = '';
          opts.onEndOfTurn?.();
        }
        finalize();
      });

      const session: TranscriberSession = {
        push(chunk) {
          if (finished || chunk.length === 0) return;
          const now = deps.clock.nowMs();
          // Raw PCM says exactly how long it is; compressed audio is timed by the clock.
          const sec =
            pcmSeconds(opts.format, chunk.length) ??
            (lastPushMs === undefined ? 0 : Math.min(1, (now - lastPushMs) / 1000));
          lastPushMs = now;
          unrecordedSec += sec;
          if (deps.meter && !deps.meter.charge(sec * usdPerSecond)) return;
          if (ws.readyState === SOCKET_OPEN) ws.send(chunk);
          else if (pendingBytes + chunk.length <= maxPending) {
            pending.push(chunk);
            pendingBytes += chunk.length;
          }
        },
        async end() {
          if (finished) return;
          ending = true;
          if (ws.readyState === SOCKET_OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
          else ws.close();
          let handle: ReturnType<typeof deps.clock.setTimeout> | undefined;
          const timer = new Promise<void>((resolve) => {
            handle = deps.clock.setTimeout(resolve, 5000);
          });
          await Promise.race([closedP, timer]);
          if (handle !== undefined) deps.clock.clearTimeout(handle);
          finished = true;
          // After CloseStream no EndOfTurn comes: the last update is the final words.
          if (lastUpdate !== '') {
            opts.onFinal({
              text: lastUpdate,
              startMs: Math.round(lastWindow.start * 1000),
              endMs: Math.round(lastWindow.end * 1000),
            });
            lastUpdate = '';
            opts.onEndOfTurn?.();
          }
          finalize();
          ws.close();
        },
        closed: () => finished,
        abort() {
          if (finished) return;
          finished = true;
          finalize();
          ws.close();
        },
      };
      return session;
    },
  };
}
