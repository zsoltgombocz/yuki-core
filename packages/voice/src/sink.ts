import type { Clock, Logger } from '@yuki/kernel';
import type { AudioFormat, SynthSession, VoiceSink, VoiceSynth } from './types.js';

/** Plays audio into a lane (a voice channel, a page); resolves when it played out or stopped. */
export type AudioPlayer = (
  lane: string,
  audio: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) => Promise<void>;

/** Dependencies of {@link createVoiceSink}. */
export type VoiceSinkDeps = {
  synth: VoiceSynth;
  /** The audio format asked of the synthesizer and handed to the player. */
  format: AudioFormat;
  play: AudioPlayer;
  clock: Clock;
  logger: Logger;
  speed?: number;
  /** How she says it, from the reply's mood (a style line for the synthesizer), or undefined. */
  style?: (mood: string | undefined) => string | undefined;
  /**
   * Her speaking rate at speed 1 (characters per second): when she is cut off,
   * the clauses she reached in the time she spoke are what she said (default 15).
   */
  charsPerSecond?: number;
  /**
   * A short pre-recorded acknowledgement ("mm", "hm?") played when no audio of
   * the reply exists this long after the reply started: stage behaviour, never
   * part of what she said. Absent: off.
   */
  ack?: { afterMs: number; clip: Uint8Array };
  /** Time from the start of the reply to its first audio (for latency logs and tests). */
  onFirstAudio?: (lane: string, ms: number) => void;
  /** Each clause as it goes to her voice (her echo is told from it). */
  onClause?: (lane: string, clause: string) => void;
};

/**
 * Create the {@link VoiceSink}: one synthesis session per reply, each checked
 * clause pushed the moment it arrives (audio of the first clause plays while
 * the rest is still being written). A barge-in (the signal) stops synthesis
 * and playback; what she said is then the clauses she reached while speaking,
 * never the whole reply. Playback that ends early for any other reason (the
 * player or the synthesizer failed, she left the channel) counts the same
 * way, and a reply of which no audio played at all said nothing. An
 * `interrupt` from the stream itself (a clause the gate held) ends the reply
 * after what already passed.
 */
export function createVoiceSink(deps: VoiceSinkDeps): VoiceSink {
  const cps = (deps.charsPerSecond ?? 15) * (deps.speed ?? 1);
  return {
    async speak(stream, opts) {
      const ac = new AbortController();
      let cutAt: number | undefined;
      const cut = (): void => {
        cutAt = deps.clock.nowMs();
        ac.abort(new Error('interrupted'));
      };
      if (opts.signal.aborted) return { spokenText: '', interrupted: true };
      opts.signal.addEventListener('abort', cut, { once: true });
      const began = deps.clock.nowMs();
      const clauses: { text: string; at: number }[] = [];
      let chars = 0;
      let session: SynthSession | undefined;
      let playing: Promise<void> | undefined;
      let firstAudioMs: number | undefined;
      let ackTimer: ReturnType<Clock['setTimeout']> | undefined;

      const output = async function* (s: SynthSession): AsyncGenerator<Uint8Array> {
        const it = s.audio[Symbol.asyncIterator]();
        let first = it.next();
        const ack = deps.ack;
        if (ack) {
          const timeout = new Promise<'ack'>((resolve) => {
            ackTimer = deps.clock.setTimeout(
              () => {
                resolve('ack');
              },
              Math.max(0, ack.afterMs - (deps.clock.nowMs() - began)),
            );
          });
          const winner = await Promise.race([first.then(() => 'audio' as const), timeout]);
          if (ackTimer !== undefined) deps.clock.clearTimeout(ackTimer);
          if (winner === 'ack' && !ac.signal.aborted) yield ack.clip;
        }
        for (;;) {
          const r = await first;
          if (r.done === true || ac.signal.aborted) return;
          if (firstAudioMs === undefined) {
            firstAudioMs = deps.clock.nowMs();
            deps.onFirstAudio?.(opts.lane, firstAudioMs - began);
            opts.onStage?.('first_audio');
          }
          yield r.value;
          first = it.next();
        }
      };
      const open = (mood: string | undefined): SynthSession => {
        const style = deps.style?.(mood);
        const s = deps.synth.stream({
          voice: opts.voice,
          format: deps.format,
          signal: ac.signal,
          ...(deps.speed !== undefined ? { speed: deps.speed } : {}),
          ...(style !== undefined ? { style } : {}),
        });
        playing = deps.play(opts.lane, output(s), ac.signal).catch((e: unknown) => {
          deps.logger.warn({ lane: opts.lane, err: e }, 'voice playback failed');
          // Playback ended early (the synthesizer failed, she left the channel): treat it as a
          // cut at this moment, and stop synthesizing (and paying for) the rest.
          if (!ac.signal.aborted) cut();
        });
        return s;
      };

      let mood: string | undefined;
      try {
        for await (const d of stream) {
          if (ac.signal.aborted) break;
          if (d.type === 'mood') {
            mood = d.mood;
            continue;
          }
          if (d.type === 'control') break;
          if (d.text.trim() === '') continue;
          if (!session) {
            session = open(mood);
            opts.onStage?.('first_clause');
          }
          clauses.push({ text: d.text, at: chars });
          chars += d.text.length;
          session.pushText(d.text);
          deps.onClause?.(opts.lane, d.text);
        }
      } finally {
        session?.end();
      }
      if (playing) await playing;
      opts.signal.removeEventListener('abort', cut);
      if (ackTimer !== undefined) deps.clock.clearTimeout(ackTimer);
      const interrupted = ac.signal.aborted;
      let said: typeof clauses;
      // No audio was ever played: nothing was said, whatever the reason.
      if (firstAudioMs === undefined) said = [];
      else if (!interrupted) said = clauses;
      else {
        // She reached the clauses that started within the time she spoke.
        const reached = (((cutAt ?? deps.clock.nowMs()) - firstAudioMs) / 1000) * cps;
        said = clauses.filter((c) => c.at <= reached);
      }
      return {
        spokenText: said
          .map((c) => c.text)
          .join('')
          .trim(),
        interrupted,
      };
    },
  };
}
