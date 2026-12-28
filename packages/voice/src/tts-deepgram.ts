import { z } from 'zod';
import { createAsyncQueue } from './async-queue.js';
import { bytesOf, nodeSocketFactory, SOCKET_OPEN, type VoiceSocket } from './socket.js';
import { mayStart, recordUse, type VoiceProviderDeps, type VoiceSocketDeps } from './usage.js';
import type { AudioFormat, SynthSession, VoiceSynth } from './types.js';

/** Sample rates Deepgram speaks raw 16-bit PCM in. */
export const DEEPGRAM_TTS_RATES = [8000, 16_000, 24_000, 32_000, 48_000] as const;

/** Dependencies of {@link createDeepgramSynth}. */
export type DeepgramSynthDeps = VoiceProviderDeps &
  VoiceSocketDeps & {
    apiKey: string;
    /** The streaming speech endpoint, `wss://api.deepgram.com/v1/speak`. */
    url: string;
    /** Estimated USD per 1,000 characters (Deepgram bills the characters sent). */
    usdPer1kChars: number;
    /** The voice and format a connection opened ahead is made for (settings are fixed per connection). */
    warmVoice?: string;
    warmFormat?: AudioFormat;
    /** Flushes Deepgram accepts in a minute (it ignores more, with a warning). Default 20. */
    flushesPerMinute?: number;
    /** Give up when the socket has not opened after this long (default 10 s). */
    startTimeoutMs?: number;
    /** Give up when the last audio has not come this long after the end (default 20 s). */
    endTimeoutMs?: number;
    /** How long a connection opened ahead is kept (default 20 s). */
    warmMs?: number;
    purpose?: string;
  };

const messageSchema = z.looseObject({
  type: z.string().optional(),
  description: z.string().optional(),
  code: z.string().optional(),
  err_code: z.string().optional(),
  err_msg: z.string().optional(),
});

/** Longest text in one Speak message (Deepgram refuses more than 2,000 characters). */
const MAX_SPEAK_CHARS = 1900;
/** Unflushed text this long is flushed even without a sentence end. */
const FLUSH_AFTER_CHARS = 120;
/** Flushes kept back for the end of a reply, so its last words are always spoken. */
const END_RESERVE = 2;

/** The query of one connection: the voice is Deepgram's model id (e.g. `aura-2-thalia-en`). */
function speakUrl(base: string, voice: string, format: AudioFormat, speed?: number): string {
  const url = new URL(base);
  url.searchParams.set('model', voice);
  url.searchParams.set('encoding', 'linear16');
  url.searchParams.set('sample_rate', String(format.sampleRate));
  if (speed !== undefined && speed !== 1)
    url.searchParams.set('speed', String(Math.min(1.5, Math.max(0.7, speed))));
  return url.href;
}

/** Whether Deepgram can speak this format: mono 16-bit PCM at one of its rates. */
export function deepgramSpeaks(format: AudioFormat): boolean {
  return (
    format.encoding === 'pcm_s16le' &&
    format.channels === 1 &&
    (DEEPGRAM_TTS_RATES as readonly number[]).includes(format.sampleRate)
  );
}

/**
 * Streaming text to speech on Deepgram (Aura-2) over its WebSocket: each clause
 * goes out as a Speak message, and a Flush at each sentence end (within
 * Deepgram's flushes per minute) makes the audio for it come back at once.
 * The reply ends when every flush is answered. Raw 16-bit mono PCM only. The
 * characters sent are metered live and recorded at the end.
 */
export function createDeepgramSynth(deps: DeepgramSynthDeps): VoiceSynth & {
  /** Open a connection ahead of the next reply (someone started speaking); free. */
  warm(): void;
} {
  const open = deps.socket ?? nodeSocketFactory;
  const purpose = deps.purpose ?? 'voice_tts';
  const log = deps.logger;
  const perChar = deps.usdPer1kChars / 1000;
  const headers = { authorization: `Token ${deps.apiKey}` };
  const flushLimit = deps.flushesPerMinute ?? 20;
  /** When the flushes of the last minute were sent (shared by every reply). */
  const flushTimes: number[] = [];
  const flushRoom = (): number => {
    const now = deps.clock.nowMs();
    while (flushTimes.length > 0 && now - (flushTimes[0] ?? now) >= 60_000) flushTimes.shift();
    return flushLimit - flushTimes.length;
  };
  let warmed:
    { ws: VoiceSocket; url: string; timer: ReturnType<typeof deps.clock.setTimeout> } | undefined;
  const takeWarm = (url: string): VoiceSocket | undefined => {
    const w = warmed;
    if (w?.url !== url) return undefined;
    warmed = undefined;
    deps.clock.clearTimeout(w.timer);
    return w.ws.readyState <= SOCKET_OPEN ? w.ws : undefined;
  };

  return {
    warm() {
      if (warmed || deps.warmVoice === undefined || deps.warmFormat === undefined) return;
      if (!deepgramSpeaks(deps.warmFormat) || !mayStart(deps)) return;
      try {
        const url = speakUrl(deps.url, deps.warmVoice, deps.warmFormat);
        const ws = open(url, headers);
        const timer = deps.clock.setTimeout(() => {
          if (warmed?.ws === ws) warmed = undefined;
          ws.close();
        }, deps.warmMs ?? 20_000);
        ws.addEventListener('close', () => {
          if (warmed?.ws === ws) {
            deps.clock.clearTimeout(warmed.timer);
            warmed = undefined;
          }
        });
        ws.addEventListener('error', () => undefined);
        warmed = { ws, url, timer };
      } catch (e) {
        log.debug({ provider: 'deepgram', err: e }, 'voice synthesis warm-up failed');
      }
    },
    stream(opts): SynthSession {
      const audio = createAsyncQueue<Uint8Array>();
      const dead: SynthSession = { pushText: () => undefined, end: () => undefined, audio };
      if (!deepgramSpeaks(opts.format)) {
        log.warn(
          { provider: 'deepgram', format: opts.format },
          'voice synthesis refused: Deepgram speaks mono 16-bit PCM only',
        );
        audio.close();
        return dead;
      }
      if (!mayStart(deps)) {
        log.warn({ provider: 'deepgram' }, 'voice synthesis refused: budget or session cap');
        audio.close();
        return dead;
      }
      if (opts.signal?.aborted === true) {
        audio.close();
        return dead;
      }
      const url = speakUrl(deps.url, opts.voice, opts.format, opts.speed);
      const started = deps.clock.nowMs();
      let ws: VoiceSocket;
      try {
        ws = takeWarm(url) ?? open(url, headers);
      } catch (e) {
        log.warn({ provider: 'deepgram', err: e }, 'voice synthesis could not connect');
        audio.close();
        return dead;
      }
      let opened = ws.readyState === SOCKET_OPEN;
      let ended = false;
      let over = false;
      let chars = 0;
      let unflushed = 0;
      let flushesSent = 0;
      let flushesDone = 0;
      const waiting: string[] = [];
      const hooks: { unsubscribe?: (() => void) | undefined } = {};
      let timer: ReturnType<typeof deps.clock.setTimeout> | undefined;
      const clearTimer = (): void => {
        if (timer !== undefined) deps.clock.clearTimeout(timer);
        timer = undefined;
      };
      const send = (msg: Record<string, unknown>): void => {
        const text = JSON.stringify(msg);
        if (opened) ws.send(text);
        else waiting.push(text);
      };
      const flush = (): void => {
        send({ type: 'Flush' });
        flushTimes.push(deps.clock.nowMs());
        flushesSent++;
        unflushed = 0;
      };
      const finish = (outcome: string, error?: string): void => {
        if (over) return;
        over = true;
        clearTimer();
        hooks.unsubscribe?.();
        opts.signal?.removeEventListener('abort', onAbort);
        const charged = chars * perChar;
        if (chars > 0 || outcome !== 'ok')
          recordUse(
            deps,
            {
              role: 'tts',
              model: `deepgram/${opts.voice}`,
              purpose,
              inputTokens: chars,
              outputTokens: 0,
              costUsd: charged,
              latencyMs: deps.clock.nowMs() - started,
              outcome,
              ...(error !== undefined ? { error } : {}),
            },
            charged,
          );
        // Audio cut short by a failure or the meter is an error for the reader: the sink then
        // counts only what was played as said.
        if (outcome === 'ok' || outcome === 'interrupted') audio.close();
        else audio.fail(new Error(`voice synthesis ended early: ${outcome}`));
        if (ws.readyState === SOCKET_OPEN && outcome === 'ok') ws.send('{"type":"Close"}');
        if (ws.readyState <= SOCKET_OPEN) ws.close();
      };
      const maybeDone = (): void => {
        if (ended && flushesDone >= flushesSent) finish('ok');
      };
      const onAbort = (): void => {
        finish('interrupted');
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      hooks.unsubscribe = deps.meter?.onStop((why) => {
        log.warn({ provider: 'deepgram', why }, 'voice synthesis stopped by the meter');
        finish('budget_stopped');
      });
      if (!opened)
        timer = deps.clock.setTimeout(() => {
          if (!opened) {
            log.warn({ provider: 'deepgram' }, 'voice synthesis did not start in time');
            finish('error', 'start timeout');
          }
        }, deps.startTimeoutMs ?? 10_000);

      ws.addEventListener('open', () => {
        if (over || opened) return;
        opened = true;
        clearTimer();
        for (const m of waiting.splice(0)) ws.send(m);
      });
      ws.addEventListener('message', (e) => {
        if (over) return;
        const bytes = bytesOf(e.data);
        if (bytes) {
          if (bytes.length > 0) audio.push(bytes);
          return;
        }
        if (typeof e.data !== 'string') return;
        let raw: unknown;
        try {
          raw = JSON.parse(e.data);
        } catch {
          return;
        }
        const m = messageSchema.safeParse(raw);
        if (!m.success) return;
        if (m.data.type === 'Flushed') {
          flushesDone++;
          maybeDone();
        } else if (m.data.type === 'Warning') {
          log.warn(
            {
              provider: 'deepgram',
              code: (m.data.code ?? '').slice(0, 80),
              message: (m.data.description ?? '').slice(0, 200),
            },
            'voice synthesis warning',
          );
        } else if (m.data.err_code !== undefined || m.data.type === 'Error') {
          const code = (m.data.err_code ?? m.data.code ?? 'error').slice(0, 80);
          log.warn(
            { provider: 'deepgram', code, message: (m.data.err_msg ?? '').slice(0, 200) },
            'voice synthesis failed',
          );
          finish('error', code);
        }
      });
      ws.addEventListener('error', (e) => {
        if (!over) log.warn({ provider: 'deepgram', err: e }, 'voice synthesis socket error');
      });
      ws.addEventListener('close', (e) => {
        if (!over) finish('error', `closed ${String(e.code)}`);
      });

      return {
        audio,
        pushText(clause) {
          const t = clause.trim();
          if (over || ended || t === '') return;
          if (deps.meter && !deps.meter.charge(t.length * perChar)) return;
          chars += t.length;
          // A space keeps the clauses apart where Deepgram joins them.
          const text = `${t} `;
          for (let i = 0; i < text.length; i += MAX_SPEAK_CHARS)
            send({ type: 'Speak', text: text.slice(i, i + MAX_SPEAK_CHARS) });
          unflushed += text.length;
          const sentenceEnd = /[.!?…]["')\]]*$/.test(t);
          if ((sentenceEnd || unflushed >= FLUSH_AFTER_CHARS) && flushRoom() > END_RESERVE) flush();
        },
        end() {
          if (over || ended) return;
          ended = true;
          if (chars === 0) {
            finish('ok');
            return;
          }
          if (unflushed > 0) flush();
          timer = deps.clock.setTimeout(() => {
            log.warn({ provider: 'deepgram' }, 'voice synthesis did not finish in time');
            finish('error', 'end timeout');
          }, deps.endTimeoutMs ?? 20_000);
          maybeDone();
        },
      };
    },
  };
}
