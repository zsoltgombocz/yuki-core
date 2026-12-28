import type {
  SynthSession,
  Transcriber,
  TranscriberSession,
  VoiceSynth,
  AudioFormat,
} from '@yuki/voice';
import type {
  DiscordVoiceGateway,
  OpusDecoderFactory,
  VoiceChannelInfo,
  VoiceConnectionPort,
  VoiceMember,
} from '../src/index.js';

export const VOICE_BOT_ID = '400000000000000009';

/** A fake voice connection: the test drives speaking and packets, and watches playback. */
export type FakePort = VoiceConnectionPort & {
  speak(userId: string): void;
  packet(userId: string, bytes?: Uint8Array): void;
  /** Chunks played so far. */
  played: Uint8Array[];
  /** Playback holds after each chunk until `release()` (or the signal aborts). */
  hold: boolean;
  release(): void;
  destroyed: boolean;
  close(reason: string): void;
  subscribed: Set<string>;
  members_: VoiceMember[];
};

function createFakePort(channelId: string, members: VoiceMember[]): FakePort {
  const speaking: ((u: string) => void)[] = [];
  const subs = new Map<string, (p: Uint8Array) => void>();
  const closed: ((r: string) => void)[] = [];
  let releaseFn: (() => void) | undefined;
  const port: FakePort = {
    channelId,
    played: [],
    hold: false,
    destroyed: false,
    subscribed: new Set(),
    members_: members,
    onSpeakingStart(h) {
      speaking.push(h);
    },
    subscribe(userId, h) {
      subs.set(userId, h);
      port.subscribed.add(userId);
      return () => {
        subs.delete(userId);
        port.subscribed.delete(userId);
      };
    },
    async play(pcm, signal) {
      // Read through a function: the signal changes while playback waits.
      const aborted = (): boolean => signal.aborted;
      for await (const c of pcm) {
        if (aborted()) return;
        port.played.push(c);
        if (port.hold) {
          await new Promise<void>((resolve) => {
            releaseFn = resolve;
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
          if (aborted()) return;
        }
      }
    },
    members: () => port.members_,
    onClosed(h) {
      closed.push(h);
    },
    destroy() {
      port.destroyed = true;
    },
    speak(userId) {
      for (const h of speaking) h(userId);
    },
    packet(userId, bytes = new Uint8Array([1, 2, 3, 4])) {
      subs.get(userId)?.(bytes);
    },
    release() {
      const r = releaseFn;
      releaseFn = undefined;
      r?.();
    },
    close(reason) {
      for (const h of closed) h(reason);
    },
  };
  return port;
}

/** A fake voice gateway with configured channels and where users are. */
export function createFakeVoiceGateway(opts: {
  channels: VoiceChannelInfo[];
  members: VoiceMember[];
}) {
  const userChannels = new Map<string, string>();
  const ports: FakePort[] = [];
  const gateway: DiscordVoiceGateway & {
    ports: FakePort[];
    userChannels: Map<string, string>;
    last(): FakePort;
  } = {
    ports,
    userChannels,
    botId: () => VOICE_BOT_ID,
    channel: (id) => Promise.resolve(opts.channels.find((c) => c.channelId === id)),
    userChannel: (u) => userChannels.get(u),
    join(info) {
      const p = createFakePort(info.channelId, opts.members);
      ports.push(p);
      return Promise.resolve(p);
    },
    last() {
      const p = ports.at(-1);
      if (!p) throw new Error('not joined');
      return p;
    },
  };
  return gateway;
}

/** One fake transcriber session: what it heard, and its callbacks to drive transcripts. */
export type FakeTranscriberSession = {
  format: AudioFormat;
  language: string | null | undefined;
  pushed: Uint8Array[];
  ended: boolean;
  final(text: string): void;
  endOfTurn(): void;
};

export function createFakeTranscriber(): Transcriber & { sessions: FakeTranscriberSession[] } {
  const sessions: FakeTranscriberSession[] = [];
  return {
    sessions,
    start(opts) {
      const s: FakeTranscriberSession = {
        format: opts.format,
        language: opts.language,
        pushed: [],
        ended: false,
        final: (text) => {
          opts.onFinal({ text, startMs: 0, endMs: 0 });
        },
        endOfTurn: () => {
          opts.onEndOfTurn?.();
        },
      };
      sessions.push(s);
      const session: TranscriberSession = {
        push: (c) => {
          s.pushed.push(c);
        },
        end: () => {
          s.ended = true;
          return Promise.resolve();
        },
        abort: () => {
          s.ended = true;
        },
      };
      return session;
    },
  };
}

/** A fake synthesizer: each clause becomes one chunk of 100 samples (mono PCM at the asked rate). */
export function createFakeSynth(): VoiceSynth & {
  clauses: string[];
  opts: { voice: string; format: AudioFormat }[];
} {
  const clauses: string[] = [];
  const opts: { voice: string; format: AudioFormat }[] = [];
  return {
    clauses,
    opts,
    stream(o) {
      opts.push({ voice: o.voice, format: o.format });
      const queue: Uint8Array[] = [];
      let ended = false;
      let wake: (() => void) | undefined;
      const poke = (): void => {
        const w = wake;
        wake = undefined;
        w?.();
      };
      o.signal?.addEventListener('abort', () => {
        ended = true;
        poke();
      });
      const session: SynthSession = {
        pushText(c) {
          clauses.push(c);
          queue.push(new Uint8Array(200));
          poke();
        },
        end() {
          ended = true;
          poke();
        },
        audio: {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = queue.shift();
              if (next) {
                yield next;
                continue;
              }
              if (ended) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        },
      };
      return session;
    },
  };
}

/** A decoder that passes packets through (the fake transcriber only counts them). */
export const passDecoder: OpusDecoderFactory = () => ({
  decode: (p) => p,
  close: () => undefined,
});
