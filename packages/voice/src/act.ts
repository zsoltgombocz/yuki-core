import { err, ok } from '@yuki/kernel';
import { gateClauses, textStream, type ActAdapter, type ReplyStream } from '@yuki/orchestrator';
import type { OutputGuard } from '@yuki/outputs';
import type { VoiceSink } from './types.js';

/** Dependencies of {@link createVoiceAct}. */
export type VoiceActDeps = {
  /** The lane prefix it serves (default `discord:voice`: lanes `discord:voice:…`). */
  target?: string;
  sink: VoiceSink;
  /** Her voice id at the synthesizer. */
  voice: string;
  /** The output guard; a public reply without one is not spoken. */
  guard: OutputGuard | undefined;
  /**
   * The first piece of a public reply may end at a comma once it holds this many
   * characters, so she starts speaking sooner (still checked); absent or 0: off.
   */
  firstChunkMinChars?: number;
};

/**
 * The act of voice lanes: the reply stream (already checked clause by clause by
 * the turn) is spoken through the {@link VoiceSink}; for a public audience each
 * clause also passes the output guard over everything said so far before it is
 * spoken. The delivered text is what she actually said: on a barge-in only the
 * part she reached, which is all that is stored.
 */
export function createVoiceAct(deps: VoiceActDeps): ActAdapter {
  return {
    target: deps.target ?? 'discord:voice',
    async send(a) {
      let stream: ReplyStream = a.stream ?? textStream(a.text ?? '');
      if (a.audience.kind === 'public') {
        const guard = deps.guard;
        if (!guard)
          return err({ code: 'no_guard', message: 'public output needs the output guard' });
        stream = gateClauses(
          stream,
          async (said) => {
            const v = await guard.check(said);
            return v.ok ? { ok: true } : { ok: false, reason: 'held_by_guard' };
          },
          undefined,
          { firstChunkMinChars: deps.firstChunkMinChars ?? 0 },
        );
      }
      const r = await deps.sink.speak(stream, {
        lane: a.lane,
        voice: deps.voice,
        signal: a.signal ?? new AbortController().signal,
        ...(a.onStage ? { onStage: a.onStage } : {}),
      });
      // Cut off before a word, or nothing to say: nothing is stored, nothing to alert.
      if (r.spokenText === '') return err({ code: 'empty', message: 'nothing was said' });
      return ok({ messageId: '', deliveredText: r.spokenText });
    },
  };
}
