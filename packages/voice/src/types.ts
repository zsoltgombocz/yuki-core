import type { ReplyDelta } from '@yuki/agent';

export type { ReplyDelta } from '@yuki/agent';

/** How audio bytes are laid out: raw 16-bit little-endian PCM, Opus packets or MP3. */
export type AudioFormat = {
  encoding: 'pcm_s16le' | 'opus' | 'mp3';
  sampleRate: number;
  channels: 1 | 2;
};

/** Speech to text for one speaker's audio, streamed in as it is heard (the ears). */
export interface Transcriber {
  /**
   * Open a session. `onPartial` hears words still being recognised, `onFinal`
   * a finished piece of speech with its offsets in the session (ms), and
   * `onEndOfTurn` that the speaker finished their turn (when the provider can tell).
   */
  start(opts: {
    language?: string | null;
    format: AudioFormat;
    onPartial?: (t: string) => void;
    onFinal: (t: { text: string; startMs: number; endMs: number }) => void;
    onEndOfTurn?: () => void;
  }): TranscriberSession;
}

/** One open transcription: audio in, transcripts out through the callbacks given at start. */
export interface TranscriberSession {
  /** Hand over the next chunk of audio, in the format given at start. */
  push(chunk: Uint8Array): void;
  /** No more audio: resolves once the last transcript was delivered. */
  end(): Promise<void>;
  /** Stop at once; nothing more is delivered. */
  abort(): void;
  /**
   * Whether the session is over (ended, aborted, or closed by the provider):
   * audio pushed now is lost, so the caller opens a new session. Absent: never
   * closes by itself.
   */
  closed?(): boolean;
}

/** Text to speech that starts speaking before the whole text is known (the mouth). */
export interface VoiceSynth {
  /** Open a session in her voice; an aborted signal stops synthesis and ends the audio. */
  stream(opts: {
    voice: string;
    speed?: number;
    style?: string;
    format: AudioFormat;
    signal?: AbortSignal;
  }): SynthSession;
}

/** One open synthesis: clauses in, audio out as soon as it exists. */
export interface SynthSession {
  /** Speak this clause after the ones before it. */
  pushText(clause: string): void;
  /** No more text: the audio ends after the last clause. */
  end(): void;
  /** The audio, in the format given at start, in order. */
  audio: AsyncIterable<Uint8Array>;
}

/**
 * Speaks a reply stream in a lane: clauses go to the synthesizer as they
 * arrive. The result says what was actually spoken; an aborted signal
 * (barge-in) stops synthesis and `interrupted` is true.
 */
export interface VoiceSink {
  speak(
    stream: AsyncIterable<ReplyDelta>,
    opts: {
      lane: string;
      voice: string;
      signal: AbortSignal;
      /** Told when the first clause goes to the synthesizer and when its first audio comes out. */
      onStage?: (stage: 'first_clause' | 'first_audio') => void;
    },
  ): Promise<{ spokenText: string; interrupted: boolean }>;
}
