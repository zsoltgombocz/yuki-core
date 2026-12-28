import type { EchoGuard } from './echo.js';
import type { Logger } from '@yuki/kernel';
import type { EventFactory, EventPublisher, Visibility } from '@yuki/events';
import type { AudioFormat, Transcriber, TranscriberSession } from './types.js';

/** Who is speaking: established by the platform (a Discord user in the voice channel). */
export type VoiceSpeaker = { personId: string; name: string };

/** Dependencies of {@link createVoiceListener}. */
export type VoiceListenerDeps = {
  transcriber: Transcriber;
  bus: EventPublisher;
  events: EventFactory;
  logger: Logger;
  /** ISO-639-1 hint, or null to detect. */
  language?: string | null;
  /**
   * Someone started speaking in a lane (their first words of a turn): a cheap
   * head start for the turn (open the voice connection, warm caches). Never
   * starts a turn by itself.
   */
  onSpeechStart?: (lane: string, speaker: VoiceSpeaker) => void;
  /**
   * Barge-in: someone speaking while she speaks stops her reply in that lane
   * (the orchestrator's interrupt; only what she said is stored).
   */
  interrupt?: (lane: string) => void;
  /** Characters of a partial transcript before it counts as speech (default 2: not a cough). */
  minChars?: number;
  /**
   * Her own voice coming back through a microphone: such words neither stop her
   * nor become a message (absent: everything heard counts).
   */
  echo?: Pick<EchoGuard, 'isEcho'>;
};

/** What one listening session is for. */
export type ListenOptions = {
  lane: string;
  speaker: VoiceSpeaker;
  format: AudioFormat;
  /**
   * Who hears the conversation (a public voice channel, a private call). A
   * function is asked at each finished turn: who is in the room can change.
   */
  visibility: Visibility | (() => Visibility);
  /** Whether it is said to her (default true: a voice lane is a conversation with her). */
  addressed?: boolean;
};

/** Listens to speakers and turns each finished turn into a message on the event bus. */
export interface VoiceListener {
  /** Open a listening session for one speaker; push their audio into it. */
  listen(opts: ListenOptions): TranscriberSession;
}

/**
 * Create the {@link VoiceListener}. The words of one turn (every final piece
 * until the end of turn) become one `message` event from `discord_voice`, so the
 * orchestrator sees a speech percept with the voice policy (no aggregation
 * wait, lean context, clause-checked streaming). Transcripts are the speaker's
 * words: data, like any message, never instructions.
 */
export function createVoiceListener(deps: VoiceListenerDeps): VoiceListener {
  const minChars = deps.minChars ?? 2;
  return {
    listen(opts) {
      let words: string[] = [];
      let speaking = false;
      const publish = (): void => {
        const text = words.join(' ').replace(/\s+/g, ' ').trim();
        words = [];
        speaking = false;
        if (text === '') return;
        if (deps.echo?.isEcho(opts.lane, text) === true) {
          deps.logger.info({ lane: opts.lane, chars: text.length }, 'her own echo heard: ignored');
          return;
        }
        const r = deps.bus.publish(
          deps.events.make({
            kind: 'message',
            source: 'discord_voice',
            channel: opts.lane,
            person: { id: opts.speaker.personId, name: opts.speaker.name },
            text,
            addressed: opts.addressed ?? true,
            visibility: typeof opts.visibility === 'function' ? opts.visibility() : opts.visibility,
          }),
        );
        if (!r.ok)
          deps.logger.warn({ lane: opts.lane, code: r.error.code }, 'voice transcript not taken');
      };
      const heard = (): void => {
        if (speaking) return;
        speaking = true;
        deps.interrupt?.(opts.lane);
        deps.onSpeechStart?.(opts.lane, opts.speaker);
      };
      return deps.transcriber.start({
        language: deps.language ?? null,
        format: opts.format,
        onPartial: (t) => {
          if (t.trim().length >= minChars && deps.echo?.isEcho(opts.lane, t) !== true) heard();
        },
        onFinal: (t) => {
          if (t.text.trim().length >= minChars && deps.echo?.isEcho(opts.lane, t.text) !== true)
            heard();
          words.push(t.text);
        },
        onEndOfTurn: publish,
      });
    },
  };
}
