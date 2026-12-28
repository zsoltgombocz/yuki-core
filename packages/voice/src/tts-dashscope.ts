import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createAsyncQueue } from './async-queue.js';
import { bytesOf, nodeSocketFactory, SOCKET_OPEN, type VoiceSocket } from './socket.js';
import { mayStart, recordUse, type VoiceProviderDeps, type VoiceSocketDeps } from './usage.js';
import type { SynthSession, VoiceSynth } from './types.js';

/** Dependencies of {@link createDashscopeSynth}. */
export type DashscopeSynthDeps = VoiceProviderDeps &
  VoiceSocketDeps & {
    apiKey: string;
    /**
     * The region's realtime WebSocket endpoint, e.g.
     * `wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference` (international) or
     * `wss://<workspace>.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference`.
     */
    url: string;
    /** Optional workspace id (`X-DashScope-WorkSpace`). */
    workspace?: string | null;
    /** e.g. `qwen-audio-3.1-tts-flash`. */
    model: string;
    /** Language hint (`en`, `zh`, …), or null. */
    language?: string | null;
    /** Billed USD per million input / output tokens (the finished task reports its tokens). */
    usdPerMillionInput: number;
    usdPerMillionOutput: number;
    /** Estimated USD per 1,000 characters: the live meter, and the cost when no tokens are reported. */
    usdPer1kChars: number;
    /** Give up when the task has not started after this long (default 10 s). */
    startTimeoutMs?: number;
    /** How long a connection opened ahead is kept (default 20 s). */
    warmMs?: number;
    purpose?: string;
  };

const eventSchema = z.looseObject({
  header: z.looseObject({
    event: z.string(),
    error_code: z.string().optional(),
    error_message: z.string().optional(),
  }),
  payload: z
    .looseObject({
      usage: z
        .looseObject({
          characters: z.number().nonnegative().optional(),
          input_tokens: z.number().nonnegative().optional(),
          output_tokens: z.number().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
});

/**
 * Streaming text to speech on Alibaba Model Studio (DashScope) over its realtime
 * WebSocket (run-task → continue-task per clause → finish-task): audio for each
 * sentence comes back as soon as it is made, in her configured voice. The
 * characters pushed are metered live; the finished task's reported usage is
 * recorded (or the character estimate when it reports none, or when cut off).
 */
export function createDashscopeSynth(deps: DashscopeSynthDeps): VoiceSynth & {
  /**
   * Open a connection ahead of the next reply (someone started speaking), so
   * the reply does not wait for the handshake. Kept at most `warmMs`; free.
   */
  warm(): void;
} {
  const open = deps.socket ?? nodeSocketFactory;
  const purpose = deps.purpose ?? 'voice_tts';
  const log = deps.logger;
  const perChar = deps.usdPer1kChars / 1000;
  const headers: Record<string, string> = { authorization: `Bearer ${deps.apiKey}` };
  if (deps.workspace) headers['X-DashScope-WorkSpace'] = deps.workspace;
  /** A connection opened ahead, while it is fresh. */
  let warmed: { ws: VoiceSocket; timer: ReturnType<typeof deps.clock.setTimeout> } | undefined;
  const takeWarm = (): VoiceSocket | undefined => {
    const w = warmed;
    warmed = undefined;
    if (!w) return undefined;
    deps.clock.clearTimeout(w.timer);
    return w.ws.readyState <= SOCKET_OPEN ? w.ws : undefined;
  };

  return {
    warm() {
      if (warmed || !mayStart(deps)) return;
      try {
        const ws = open(deps.url, headers);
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
        warmed = { ws, timer };
      } catch (e) {
        log.debug({ provider: 'dashscope', err: e }, 'voice synthesis warm-up failed');
      }
    },
    stream(opts): SynthSession {
      const audio = createAsyncQueue<Uint8Array>();
      const dead: SynthSession = { pushText: () => undefined, end: () => undefined, audio };
      if (!mayStart(deps)) {
        log.warn({ provider: 'dashscope' }, 'voice synthesis refused: budget or session cap');
        audio.close();
        return dead;
      }
      if (opts.signal?.aborted === true) {
        audio.close();
        return dead;
      }
      const taskId = randomUUID();
      const started = deps.clock.nowMs();
      let ws: VoiceSocket;
      try {
        ws = takeWarm() ?? open(deps.url, headers);
      } catch (e) {
        log.warn({ provider: 'dashscope', err: e }, 'voice synthesis could not connect');
        audio.close();
        return dead;
      }
      let taskStarted = false;
      let ended = false;
      let over = false;
      let chars = 0;
      const waiting: string[] = [];
      const hooks: { unsubscribe?: (() => void) | undefined } = {};
      let startTimer: ReturnType<typeof deps.clock.setTimeout> | undefined;
      const clearStartTimer = (): void => {
        if (startTimer !== undefined) deps.clock.clearTimeout(startTimer);
        startTimer = undefined;
      };
      const command = (action: string, payload: Record<string, unknown>): void => {
        ws.send(
          JSON.stringify({ header: { action, task_id: taskId, streaming: 'duplex' }, payload }),
        );
      };
      const finish = (
        outcome: string,
        usage?: {
          characters?: number | undefined;
          input_tokens?: number | undefined;
          output_tokens?: number | undefined;
        },
        error?: string,
      ): void => {
        if (over) return;
        over = true;
        clearStartTimer();
        hooks.unsubscribe?.();
        opts.signal?.removeEventListener('abort', onAbort);
        const charged = chars * perChar;
        const tokens =
          usage?.input_tokens !== undefined || usage?.output_tokens !== undefined
            ? { in: usage.input_tokens ?? 0, out: usage.output_tokens ?? 0 }
            : undefined;
        const cost = tokens
          ? (tokens.in * deps.usdPerMillionInput + tokens.out * deps.usdPerMillionOutput) / 1e6
          : (usage?.characters ?? chars) * perChar;
        if (chars > 0 || outcome !== 'ok')
          recordUse(
            deps,
            {
              role: 'tts',
              model: `dashscope/${deps.model}`,
              purpose,
              inputTokens: tokens?.in ?? usage?.characters ?? chars,
              outputTokens: tokens?.out ?? 0,
              costUsd: cost,
              latencyMs: deps.clock.nowMs() - started,
              outcome,
              ...(error !== undefined ? { error } : {}),
            },
            charged,
          );
        // Audio cut short by a failure or the meter is an error for the reader: the sink then
        // counts only what was played as said, never the clauses that were never synthesized.
        if (outcome === 'ok' || outcome === 'interrupted') audio.close();
        else audio.fail(new Error(`voice synthesis ended early: ${outcome}`));
        // Also a socket still connecting (a reply cut before it opened): never left open.
        if (ws.readyState <= SOCKET_OPEN) ws.close();
      };
      const onAbort = (): void => {
        finish('interrupted');
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      hooks.unsubscribe = deps.meter?.onStop((why) => {
        log.warn({ provider: 'dashscope', why }, 'voice synthesis stopped by the meter');
        finish('budget_stopped');
      });
      startTimer = deps.clock.setTimeout(() => {
        if (!taskStarted) {
          log.warn({ provider: 'dashscope' }, 'voice synthesis did not start in time');
          finish('error', undefined, 'start timeout');
        }
      }, deps.startTimeoutMs ?? 10_000);

      const runTask = (): void => {
        if (over) return;
        command('run-task', {
          task_group: 'audio',
          task: 'tts',
          function: 'SpeechSynthesizer',
          model: deps.model,
          parameters: {
            text_type: 'PlainText',
            voice: opts.voice,
            format: opts.format.encoding === 'pcm_s16le' ? 'pcm' : opts.format.encoding,
            sample_rate: opts.format.sampleRate,
            rate: opts.speed ?? 1,
            volume: 50,
            pitch: 1,
            ...(opts.style !== undefined && opts.style !== '' ? { instruction: opts.style } : {}),
            ...(deps.language ? { language_hints: [deps.language] } : {}),
          },
          input: {},
        });
      };
      // A warmed connection may be open already.
      if (ws.readyState === SOCKET_OPEN) runTask();
      else ws.addEventListener('open', runTask);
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
        const m = eventSchema.safeParse(raw);
        if (!m.success) return;
        const ev = m.data.header.event;
        if (ev === 'task-started') {
          taskStarted = true;
          clearStartTimer();
          for (const t of waiting.splice(0)) command('continue-task', { input: { text: t } });
          if (ended) command('finish-task', { input: {} });
        } else if (ev === 'task-finished') {
          finish('ok', m.data.payload?.usage);
        } else if (ev === 'task-failed') {
          const code = (m.data.header.error_code ?? 'failed').slice(0, 80);
          log.warn(
            {
              provider: 'dashscope',
              code,
              message: (m.data.header.error_message ?? '').slice(0, 200),
            },
            'voice synthesis failed',
          );
          finish('error', undefined, code);
        }
      });
      ws.addEventListener('error', (e) => {
        if (!over) log.warn({ provider: 'dashscope', err: e }, 'voice synthesis socket error');
      });
      ws.addEventListener('close', (e) => {
        if (!over) finish('error', undefined, `closed ${String(e.code)}`);
      });

      return {
        audio,
        pushText(clause) {
          const t = clause.trim();
          if (over || ended || t === '') return;
          if (deps.meter && !deps.meter.charge(t.length * perChar)) return;
          chars += t.length;
          // A space keeps the clauses apart where the text joins them.
          const text = `${t} `;
          if (taskStarted) command('continue-task', { input: { text } });
          else waiting.push(text);
        },
        end() {
          if (over || ended) return;
          ended = true;
          if (chars === 0) {
            finish('ok');
            return;
          }
          if (taskStarted) command('finish-task', { input: {} });
        },
      };
    },
  };
}
