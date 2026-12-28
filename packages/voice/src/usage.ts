import type { Clock, Logger } from '@yuki/kernel';
import type { BudgetGuard } from '@yuki/llm';
import type { LlmCallRepository } from '@yuki/memory';
import type { VoiceMeter } from './meter.js';
import type { VoiceSocketFactory } from './socket.js';
import type { AudioFormat } from './types.js';

/** What every provider needs to record its use and stay inside the budget. */
export type VoiceProviderDeps = {
  /** Every use lands here (role `stt` or `tts`) with its cost: it counts toward the day's budget. */
  calls: Pick<LlmCallRepository, 'record'>;
  budget: Pick<BudgetGuard, 'status'>;
  clock: Clock;
  logger: Logger;
  /** The live meter of the current voice session; absent: only the day's budget is checked. */
  meter?: VoiceMeter;
};

/** Providers that talk over a WebSocket also take a socket factory (tests use a fake). */
export type VoiceSocketDeps = { socket?: VoiceSocketFactory };

/** One row for `llm_calls`. */
export type VoiceUse = {
  role: 'stt' | 'tts';
  model: string;
  purpose: string;
  /** Characters spoken (tts) or audio seconds heard, rounded (stt), or the vendor's tokens. */
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  outcome: string;
  error?: string;
};

/** Record one use; the meter learns that this part of its pending spend is now recorded. */
export function recordUse(
  deps: Pick<VoiceProviderDeps, 'calls' | 'meter'>,
  use: VoiceUse,
  charged: number,
): void {
  deps.calls.record({ attempt: 1, cachedTokens: 0, ...use });
  deps.meter?.settle(charged);
}

/** Whether a session may start: the meter allows it, or (without one) the day's budget has room. */
export function mayStart(deps: Pick<VoiceProviderDeps, 'budget' | 'meter'>): boolean {
  if (deps.meter) return deps.meter.allowed();
  const s = deps.budget.status();
  return s.spentUsd < s.dailyUsd;
}

/** Seconds of raw PCM in `bytes`, or undefined for a compressed format. */
export function pcmSeconds(format: AudioFormat, bytes: number): number | undefined {
  if (format.encoding !== 'pcm_s16le' || format.sampleRate <= 0) return undefined;
  return bytes / (format.sampleRate * 2 * format.channels);
}
