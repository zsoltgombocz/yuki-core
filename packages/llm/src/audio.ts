import { err, ok, type Clock, type Logger, type Result } from '@yuki/kernel';
import type { LlmCallRepository } from '@yuki/memory';
import { z } from 'zod';
import type { BudgetGuard } from './budget.js';
import { llmError, type LlmError } from './types.js';

/** Speech audio as the TTS endpoint returned it. */
export type SpeechAudio = { audio: Uint8Array; mediaType: string };

/** Text to speech on an OpenRouter-compatible `/audio/speech` endpoint. */
export interface SpeechSynthesizer {
  /**
   * One piece of text as audio, with an optional style line (how to say it: the reply's mood).
   * Every attempt is recorded with its (estimated) cost.
   */
  speak(
    text: string,
    purpose: string,
    opts?: { instructions?: string | null; signal?: AbortSignal },
  ): Promise<Result<SpeechAudio, LlmError>>;
}

/** Speech to text on an OpenRouter-compatible `/audio/transcriptions` endpoint. */
export interface SpeechTranscriber {
  /** The words in a recording. Every attempt is recorded with its cost. */
  transcribe(
    audio: Uint8Array,
    format: string,
    purpose: string,
    signal?: AbortSignal,
  ): Promise<Result<{ text: string }, LlmError>>;
}

type AudioDeps = {
  apiKey: string;
  baseUrl: string;
  calls: Pick<LlmCallRepository, 'record'>;
  budget: Pick<BudgetGuard, 'status'>;
  clock: Clock;
  logger: Logger;
  fetch?: typeof fetch;
  /** Give up after this long (default 20 s). */
  timeoutMs?: number;
};

/** Dependencies of {@link createSpeechSynthesizer}. */
export type SpeechSynthesizerDeps = AudioDeps & {
  model: string;
  /** The provider's voice id, or null for the model's default. */
  voice: string | null;
  speed: number;
  /**
   * Estimated USD per 1,000 input characters: the raw audio response carries no cost, so the
   * recorded cost is this estimate (tune it against the provider's activity page).
   */
  usdPer1kChars: number;
};

/** Dependencies of {@link createSpeechTranscriber}. */
export type SpeechTranscriberDeps = AudioDeps & {
  model: string;
  /** ISO-639-1 hint, or null to let the model detect it. */
  language: string | null;
  /** USD per minute of audio, used when the response reports no cost. */
  usdPerMinute: number;
};

const transcriptionSchema = z.object({
  text: z.string(),
  usage: z
    .object({
      seconds: z.number().nonnegative().optional(),
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
      cost: z.number().nonnegative().optional(),
    })
    .optional(),
});

const httpError = (what: string, status: number): LlmError =>
  llmError(
    status === 401 ? 'auth' : status === 429 ? 'rate_limited' : 'server',
    `${what}: http ${String(status)}`,
    { status, retryable: status === 429 || status >= 500 },
  );

const spent = (budget: Pick<BudgetGuard, 'status'>): boolean => {
  const s = budget.status();
  return s.spentUsd >= s.dailyUsd;
};

const timeoutSignal = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/**
 * A TTS client. Refused once the day's budget is spent; every attempt lands in `llm_calls`
 * (role `tts`) with its characters and estimated cost. The API key stays in this process.
 */
export function createSpeechSynthesizer(deps: SpeechSynthesizerDeps): SpeechSynthesizer {
  const doFetch = deps.fetch ?? fetch;
  return {
    async speak(text, purpose, opts = {}) {
      const instructions = opts.instructions ?? null;
      if (spent(deps.budget))
        return err(llmError('budget_exceeded', 'the daily budget is spent', { retryable: false }));
      const started = deps.clock.nowMs();
      const record = (outcome: string, error?: string): void => {
        deps.calls.record({
          role: 'tts',
          model: deps.model,
          purpose,
          attempt: 1,
          inputTokens: text.length,
          cachedTokens: 0,
          outputTokens: 0,
          costUsd: outcome === 'ok' ? (text.length / 1000) * deps.usdPer1kChars : 0,
          latencyMs: deps.clock.nowMs() - started,
          outcome,
          ...(error !== undefined ? { error } : {}),
        });
      };
      let res: Response;
      try {
        res = await doFetch(`${deps.baseUrl.replace(/\/+$/, '')}/audio/speech`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
          body: JSON.stringify({
            model: deps.model,
            input: text,
            ...(deps.voice !== null ? { voice: deps.voice } : {}),
            ...(instructions !== null ? { instructions } : {}),
            response_format: 'mp3',
            speed: deps.speed,
          }),
          signal: timeoutSignal(deps.timeoutMs ?? 20_000, opts.signal),
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        record('error', message.slice(0, 200));
        return err(llmError('network', `speech: ${message}`, { retryable: true }));
      }
      if (!res.ok) {
        record('error', `http ${String(res.status)}`);
        return err(httpError('speech', res.status));
      }
      const mediaType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim() ?? '';
      if (!mediaType.startsWith('audio/')) {
        record('invalid_response', `content-type ${mediaType.slice(0, 60)}`);
        return err(llmError('invalid_response', 'speech: not audio', { retryable: false }));
      }
      const audio = new Uint8Array(await res.arrayBuffer());
      if (audio.length === 0) {
        record('invalid_response', 'empty audio');
        return err(llmError('invalid_response', 'speech: empty audio', { retryable: false }));
      }
      record('ok');
      return ok({ audio, mediaType });
    },
  };
}

/**
 * An STT client. Refused once the day's budget is spent; every attempt lands in `llm_calls`
 * (role `stt`) with the cost the response reports (or the per-minute fallback).
 */
export function createSpeechTranscriber(deps: SpeechTranscriberDeps): SpeechTranscriber {
  const doFetch = deps.fetch ?? fetch;
  return {
    async transcribe(audio, format, purpose, signal) {
      if (spent(deps.budget))
        return err(llmError('budget_exceeded', 'the daily budget is spent', { retryable: false }));
      const started = deps.clock.nowMs();
      const record = (
        outcome: string,
        usage: { tokensIn: number; tokensOut: number; usd: number },
        error?: string,
      ): void => {
        deps.calls.record({
          role: 'stt',
          model: deps.model,
          purpose,
          attempt: 1,
          inputTokens: usage.tokensIn,
          cachedTokens: 0,
          outputTokens: usage.tokensOut,
          costUsd: usage.usd,
          latencyMs: deps.clock.nowMs() - started,
          outcome,
          ...(error !== undefined ? { error } : {}),
        });
      };
      const none = { tokensIn: 0, tokensOut: 0, usd: 0 };
      let res: Response;
      try {
        res = await doFetch(`${deps.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
          body: JSON.stringify({
            model: deps.model,
            input_audio: { data: Buffer.from(audio).toString('base64'), format },
            ...(deps.language !== null ? { language: deps.language } : {}),
          }),
          signal: timeoutSignal(deps.timeoutMs ?? 20_000, signal),
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        record('error', none, message.slice(0, 200));
        return err(llmError('network', `transcription: ${message}`, { retryable: true }));
      }
      if (!res.ok) {
        record('error', none, `http ${String(res.status)}`);
        return err(httpError('transcription', res.status));
      }
      const parsed = transcriptionSchema.safeParse(await res.json().catch(() => undefined));
      if (!parsed.success) {
        record('invalid_response', none);
        return err(
          llmError('invalid_response', 'transcription: unexpected response', { retryable: false }),
        );
      }
      const u = parsed.data.usage;
      record('ok', {
        tokensIn: u?.input_tokens ?? 0,
        tokensOut: u?.output_tokens ?? 0,
        usd: u?.cost ?? ((u?.seconds ?? 0) / 60) * deps.usdPerMinute,
      });
      return ok({ text: parsed.data.text.trim() });
    },
  };
}

/**
 * Split a reply into parts for speech, at sentence ends where it can: the first part is spoken
 * while the next is made. Parts are at most `maxChars` long (a long sentence is cut at a comma
 * or a space). Expression codes, emoji and stage directions between asterisks are not read
 * aloud.
 */
export function speechParts(text: string, maxChars: number): string[] {
  const clean = text
    // Stage directions between asterisks (*voice drops, quiet*) are read, not spoken.
    .replace(/\*[^*\n]{1,200}\*/g, ' ')
    .replace(/\p{Extended_Pictographic}(‍\p{Extended_Pictographic}|️)*/gu, '')
    .replace(/[~☆★♪♡]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean === '') return [];
  const sentences = clean.match(/[^.!?…]+(?:[.!?…]+|$)/g) ?? [clean];
  const parts: string[] = [];
  const push = (s: string): void => {
    let rest = s.trim();
    while (rest.length > maxChars) {
      const window = rest.slice(0, maxChars);
      const cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf(' '));
      const at = cut > maxChars / 3 ? cut + 1 : maxChars;
      parts.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest !== '') parts.push(rest);
  };
  let current = '';
  for (const s of sentences) {
    const t = s.trim();
    if (t === '') continue;
    // The first part stays one sentence, so speech starts soon; later short sentences join.
    if (parts.length > 0 && current !== '' && current.length + 1 + t.length <= maxChars) {
      current = `${current} ${t}`;
      continue;
    }
    if (current !== '') push(current);
    current = t;
    if (parts.length === 0) {
      push(current);
      current = '';
    }
  }
  if (current !== '') push(current);
  return parts.filter((p) => /[\p{L}\p{N}]/u.test(p));
}
