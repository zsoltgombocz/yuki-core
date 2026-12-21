import type { ChannelId, Logger } from '@yuki/kernel';
import type { EventBus, EventFactory, Visibility } from '@yuki/events';
import type { MessageRepository, RunTrace } from '@yuki/memory';
import {
  chooseExpression,
  placeExpression,
  stripExpressions,
  type ExpressionPools,
} from '@yuki/persona';

/** A reply after the expression stage. */
export type ExpressedReply = {
  /** The text to deliver: stripped of model-written emoji, with the chosen expression placed. */
  text: string;
  /** The chosen expression, if any. */
  expression?: string;
  trace: NonNullable<RunTrace['expression']>;
};

/** Adds code-chosen expressions to chat replies and announces them. */
export interface ExpressionStage {
  /** Strip what the model wrote and add at most one expression for the mood. */
  apply(input: { lane: ChannelId; text: string; mood: string | undefined }): ExpressedReply;
  /**
   * Publish `expression_chosen` for a delivered reply (the future source of
   * avatar expressions on the stage). Does nothing when none was chosen.
   */
  announce(input: {
    runId: string;
    lane: ChannelId;
    visibility: Visibility;
    reply: ExpressedReply;
  }): void;
}

/** Create the {@link ExpressionStage}. */
export function createExpressionStage(deps: {
  pools: ExpressionPools;
  /** A lane's persona-mode pools (`expressions.yaml` `modes`), when it has a mode. */
  poolsFor?: (lane: ChannelId) => ExpressionPools | undefined;
  position: 'start' | 'end';
  noRepeatLast: number;
  messages: Pick<MessageRepository, 'recentExpressions'>;
  bus: Pick<EventBus, 'publish'>;
  events: EventFactory;
  random: () => number;
  logger: Logger;
}): ExpressionStage {
  return {
    apply({ lane, text, mood }) {
      const pools = deps.poolsFor?.(lane) ?? deps.pools;
      const clean = stripExpressions(text, pools);
      const choice = chooseExpression({
        pools,
        mood,
        recent: deps.messages.recentExpressions(lane, deps.noRepeatLast),
        random: deps.random,
      });
      const trace = {
        mood: mood ?? null,
        value: choice.value ?? null,
        position: deps.position,
        skippedRecent: choice.skippedRecent,
        stripped: clean !== text,
      };
      if (choice.value === undefined) return { text: clean, trace };
      return {
        text: placeExpression(clean, choice.value, deps.position),
        expression: choice.value,
        trace,
      };
    },
    announce({ runId, lane, visibility, reply }) {
      if (reply.expression === undefined || reply.trace.mood === null) return;
      const r = deps.bus.publish(
        deps.events.make({
          kind: 'expression_chosen',
          source: 'internal',
          channel: lane,
          addressed: false,
          visibility,
          meta: {
            run_id: runId,
            mood: reply.trace.mood,
            expression: reply.expression,
            position: reply.trace.position,
          },
        }),
      );
      if (!r.ok)
        deps.logger.warn({ run_id: runId, code: r.error.code }, 'expression event not published');
    },
  };
}
