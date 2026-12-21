import { err } from '@yuki/kernel';
import type { GuardLayer, OutputGuard } from './guard.js';
import type { TextSink } from './sink.js';

/** Notice when the guard holds an output (activity log alert: ids, never content). */
export type GuardNotice = {
  type: 'output_held';
  runId: string;
  channel: string;
  matchedIds: string[];
  /** Which check held it: the word-sequence check or the meaning check. */
  layer: GuardLayer;
};

/**
 * Wrap a sink so every public output passes the guard. Without a
 * guard, public outputs are refused: a public channel cannot work unguarded.
 */
export function createGuardedSink(
  inner: TextSink,
  deps: { guard: OutputGuard | undefined; notify: (n: GuardNotice) => void },
): TextSink {
  return {
    kind: 'text',
    typing: (channel) => inner.typing(channel),
    async deliver(out) {
      if (out.audience.kind === 'public') {
        if (!deps.guard) {
          return err({ code: 'no_guard', message: 'public output needs the output guard' });
        }
        const v = await deps.guard.check(out.text);
        if (!v.ok) {
          deps.notify({
            type: 'output_held',
            runId: out.runId,
            channel: out.channel,
            matchedIds: v.matchedIds,
            layer: v.layer ?? 'ngram',
          });
          return err({
            code: 'held_by_guard',
            message: `held: matches ${String(v.matchedIds.length)} private item(s)`,
          });
        }
      }
      return inner.deliver(out);
    },
  };
}
