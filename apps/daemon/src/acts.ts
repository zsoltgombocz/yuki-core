import { err, ok } from '@yuki/kernel';
import {
  collectReply,
  gateClauses,
  textStream,
  type ActAdapter,
  type ActSend,
  type ReplyStream,
} from '@yuki/orchestrator';
import type { OutputGuard, TextSink, YukiOutput } from '@yuki/outputs';
import type { Mood } from '@yuki/persona';
import type { VoiceSink } from '@yuki/voice';
import type { TalkFront } from './talk.js';

/** The output for the guarded sink: who it is for and how to store it. */
function outputOf(a: ActSend, text: string, mood: string | undefined): YukiOutput {
  return {
    runId: a.runId,
    channel: a.lane,
    audience: a.audience,
    text,
    ...(mood !== undefined ? { mood: mood as Mood } : {}),
    ...(a.replyToEventId !== undefined ? { replyToEventId: a.replyToEventId } : {}),
    ...(a.record
      ? {
          record: {
            sessionId: a.record.sessionId,
            label: a.record.label(),
            eventIds: a.record.eventIds,
          },
        }
      : {}),
  };
}

/** Hand a whole text to the guarded sink; the platform's first message id comes back. */
async function sendWhole(
  sink: TextSink,
  a: ActSend,
  text: string,
  mood: string | undefined,
): ReturnType<ActAdapter['send']> {
  if (text.trim() === '') return err({ code: 'empty', message: 'nothing to say' });
  const r = await sink.deliver(outputOf(a, text, mood));
  if (!r.ok) return err({ code: r.error.code, message: r.error.message });
  return ok({
    messageId: r.value.platformMessageIds[0] ?? '',
    deliveredText: text,
    ...(r.value.queued === true ? { queued: true } : {}),
  });
}

/**
 * A text act (Discord messages and DMs): a stream is collected first, then the
 * whole text goes through the guarded sink (output guard for a public
 * audience, then the outbox and the platform).
 */
export function createTextAct(target: string, sink: TextSink): ActAdapter {
  return {
    target,
    async send(a) {
      const got = await collectReply(a.stream ?? textStream(a.text ?? ''));
      return sendWhole(sink, a, got.text, got.mood?.mood);
    },
  };
}

/** Dependencies of {@link createTalkAct}. */
export type TalkActDeps = {
  talk: Pick<TalkFront, 'delta' | 'retract'>;
  /** The guarded sink the whole reply goes through at the end (the page's message, her voice). */
  sink: TextSink;
  /** The output guard; a public stream without one says nothing. */
  guard: OutputGuard | undefined;
  /** Streamed text the whole-reply sink then refused was taken back from the page (logged). */
  onRetract?: (r: { lane: string; runId: string; code: string; chars: number }) => void;
};

/**
 * The talk page's act: a stream goes to the page clause by clause as `delta`
 * events, then the whole delivered text through the guarded sink (stored, spoken).
 * A public stream passes the output guard clause by clause (everything said so
 * far) before a clause leaves, so nothing private is said even for a moment.
 */
export function createTalkAct(deps: TalkActDeps): ActAdapter {
  return {
    target: 'web',
    async send(a) {
      if (a.stream === undefined) return sendWhole(deps.sink, a, a.text ?? '', undefined);
      let stream: ReplyStream = a.stream;
      if (a.audience.kind === 'public') {
        const guard = deps.guard;
        if (!guard)
          return err({ code: 'no_guard', message: 'public output needs the output guard' });
        stream = gateClauses(stream, async (said) => {
          const v = await guard.check(said);
          return v.ok ? { ok: true } : { ok: false, reason: 'held_by_guard' };
        });
      }
      let said = '';
      let mood: string | undefined;
      for await (const d of stream) {
        if (d.type === 'mood') mood = d.mood;
        else if (d.type === 'text') {
          if (d.text === '') continue;
          deps.talk.delta(a.lane, a.runId, d.text);
          said += d.text;
        } else break;
      }
      // A clause carries the space after it; the stored reply does not.
      const r = await sendWhole(deps.sink, a, said.trimEnd(), mood);
      // The whole reply was held (or failed) after pieces of it were shown: the page removes them.
      if (!r.ok && said.trim() !== '') {
        deps.talk.retract(a.lane, a.runId);
        deps.onRetract?.({ lane: a.lane, runId: a.runId, code: r.error.code, chars: said.length });
      }
      return r;
    },
  };
}

/** Dependencies of {@link createVoiceAct}. */
export type VoiceActDeps = {
  /** Her mouth in voice channels, and the lane of the channel she is in. */
  voice: { sink: VoiceSink; connectedLane(): string | undefined };
  /** Her voice id for the synthesizer. */
  voiceId: string;
  /** The output guard; a public voice channel without one hears nothing. */
  guard: OutputGuard | undefined;
};

/**
 * The voice channel's act (`discord:voice:…`): the reply is spoken clause by
 * clause as it is written. A public channel's reply passes the output guard
 * clause by clause (everything said so far) before it is spoken, since speech
 * cannot be taken back. The delivered text is only what she actually said: a
 * barge-in or an interrupt keeps the part before it.
 */
export function createVoiceAct(deps: VoiceActDeps): ActAdapter {
  return {
    target: 'discord:voice',
    async send(a) {
      if (deps.voice.connectedLane() !== a.lane)
        return err({ code: 'not_connected', message: 'she is not in that voice channel' });
      let stream: ReplyStream = a.stream ?? textStream(a.text ?? '');
      if (a.audience.kind === 'public') {
        const guard = deps.guard;
        if (!guard)
          return err({ code: 'no_guard', message: 'public output needs the output guard' });
        stream = gateClauses(stream, async (said) => {
          const v = await guard.check(said);
          return v.ok ? { ok: true } : { ok: false, reason: 'held_by_guard' };
        });
      }
      const spoken = await deps.voice.sink.speak(stream, {
        lane: a.lane,
        voice: deps.voiceId,
        signal: new AbortController().signal,
      });
      if (spoken.spokenText.trim() === '')
        return err({ code: 'empty', message: 'nothing was said' });
      return ok({ messageId: '', deliveredText: spoken.spokenText });
    },
  };
}
