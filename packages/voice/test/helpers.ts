import { createAsyncQueue, type AsyncQueue } from '../src/async-queue.js';
import type { VoiceSocket, VoiceSocketFactory } from '../src/socket.js';
import type { SynthSession, VoiceSynth } from '../src/types.js';
import type { BudgetStatus } from '@yuki/llm';
import type { LlmCallInput } from '@yuki/memory';

/** A budget whose spend the test sets. */
export function fakeBudget(spentUsd = 0, dailyUsd = 5) {
  const state = { spentUsd, dailyUsd };
  return {
    state,
    status: (): BudgetStatus => ({
      level: state.spentUsd >= state.dailyUsd ? 'exceeded' : 'ok',
      day: '2026-12-28',
      spentUsd: state.spentUsd,
      dailyUsd: state.dailyUsd,
      byRole: {},
      slowLoop: 'normal',
      innerLife: { spentUsd: 0, capUsd: 1 },
    }),
  };
}

/** `llm_calls` in memory. */
export function fakeCalls() {
  const rows: LlmCallInput[] = [];
  return {
    rows,
    record: (c: LlmCallInput): string => {
      rows.push(c);
      return String(rows.length);
    },
  };
}

type Listener = (e: never) => void;

/** A WebSocket the test drives: it sees what was sent and plays the server. */
export class FakeSocket implements VoiceSocket {
  readyState = 0;
  binaryType = 'arraybuffer';
  sent: (string | Uint8Array)[] = [];
  closedByClient = false;
  private listeners = new Map<string, Listener[]>();
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.readyState === 3) return;
    this.closedByClient = true;
    this.readyState = 3;
    this.emit('close', { code: 1000, reason: '' });
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? [];
    l.push(fn);
    this.listeners.set(type, l);
  }
  emit(type: string, e: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) (fn as (x: unknown) => void)(e);
  }
  /** The server accepted the connection. */
  open(): void {
    this.readyState = 1;
    this.emit('open', undefined);
  }
  /** A JSON text message from the server. */
  json(v: unknown): void {
    this.emit('message', { data: JSON.stringify(v) });
  }
  /** A binary message from the server. */
  binary(bytes: number[]): void {
    this.emit('message', { data: new Uint8Array(bytes).buffer });
  }
  /** Sent JSON messages, parsed. */
  jsonSent(): unknown[] {
    return this.sent
      .filter((s): s is string => typeof s === 'string')
      .map((s): unknown => JSON.parse(s));
  }
}

/** A socket factory that keeps every socket it opened. */
export function fakeSockets(): { factory: VoiceSocketFactory; opened: FakeSocket[] } {
  const opened: FakeSocket[] = [];
  return {
    opened,
    factory: (url, headers) => {
      const s = new FakeSocket(url, headers);
      opened.push(s);
      return s;
    },
  };
}

/** A synthesizer the test drives: it records clauses, and the test emits audio. */
export function fakeSynth() {
  const sessions: {
    clauses: string[];
    ended: boolean;
    audio: AsyncQueue<Uint8Array>;
    signal: AbortSignal | undefined;
    style: string | undefined;
  }[] = [];
  const synth: VoiceSynth = {
    stream(opts): SynthSession {
      const audio = createAsyncQueue<Uint8Array>();
      const s = {
        clauses: [] as string[],
        ended: false,
        audio,
        signal: opts.signal,
        style: opts.style,
      };
      opts.signal?.addEventListener('abort', () => {
        audio.close();
      });
      sessions.push(s);
      return {
        audio,
        pushText: (c) => {
          s.clauses.push(c);
        },
        end: () => {
          s.ended = true;
        },
      };
    },
  };
  return { synth, sessions };
}

/** Let promise chains settle. */
export async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}
