import type { Clock } from '@yuki/kernel';

/** A moment of a streamed (spoken) reply, in the order they normally come. */
export type ReplyStage =
  | 'received'
  | 'context_built'
  | 'pre_act'
  | 'first_token'
  | 'first_clause'
  | 'first_audio'
  | 'finished';

/** Log field of each stage (milliseconds after the start). */
const FIELD: Record<ReplyStage, string> = {
  received: 'received_ms',
  context_built: 'context_ms',
  pre_act: 'pre_act_ms',
  first_token: 'first_token_ms',
  first_clause: 'first_clause_ms',
  first_audio: 'first_audio_ms',
  finished: 'finished_ms',
};

/**
 * The timing of one streamed reply: each stage's offset from the start (the
 * end of the person's speech, or the moment the turn's last message arrived).
 * Only measures; changes nothing about the reply.
 */
export interface ReplyTiming {
  /** The stage was reached now; only the first mark of a stage counts. */
  mark(stage: ReplyStage): void;
  /** The thinking step before the answer started (its end is the `pre_act` mark). */
  preActStarted(): void;
  /** Offsets (ms) of the stages reached so far. */
  offsets(): Partial<Record<ReplyStage, number>>;
  /**
   * One log line's fields: `<stage>_ms` for every stage reached; `pre_act` is
   * `skipped` when there was no thinking step and `unfinished` when it never ended.
   */
  fields(): Record<string, number | string>;
}

/** Create a {@link ReplyTiming} measured with the injected clock from `startMs`. */
export function createReplyTiming(deps: {
  clock: Pick<Clock, 'nowMs'>;
  startMs: number;
}): ReplyTiming {
  const at = new Map<ReplyStage, number>();
  let preAct = false;
  return {
    mark(stage) {
      if (!at.has(stage)) at.set(stage, Math.max(0, deps.clock.nowMs() - deps.startMs));
    },
    preActStarted() {
      preAct = true;
    },
    offsets() {
      return Object.fromEntries(at);
    },
    fields() {
      const out: Record<string, number | string> = {};
      for (const [stage, ms] of at) out[FIELD[stage]] = ms;
      if (!at.has('pre_act')) out.pre_act = preAct ? 'unfinished' : 'skipped';
      return out;
    },
  };
}
