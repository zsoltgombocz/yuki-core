import { err, ok, type Clock, type Logger, type Result } from '@yuki/kernel';
import { talkLaneOf } from '@yuki/context';
import type { EventFactory, EventPublisher } from '@yuki/events';
import { privateTo, type MessageRepository } from '@yuki/memory';
import type { TextSink } from '@yuki/outputs';
import type { StageEvent, StageHub } from '@yuki/stage';

/** One message of the talk page as the page shows it. */
export type TalkMessage = {
  id: string;
  role: 'owner' | 'yuki';
  text: string;
  time: string;
  mood?: string;
  expression?: string;
  runId?: string;
};

/** What a watcher of the talk page receives. */
export type TalkStreamEvent =
  { type: 'message'; message: TalkMessage } | { type: 'stage'; event: StageEvent };

/** Why a message from the page was not taken. */
export type TalkSendError = { code: 'empty' | 'too_long' | 'rejected'; message: string };

/** The talk page front: messages from the owner in, her replies and her avatar's signals out. */
export interface TalkFront {
  /** The owner's talk lane (`web:talk:<owner id>`). */
  readonly lane: string;
  /** A message the owner wrote on the page: published like any front's message. */
  send(text: string): Result<{ eventId: string }, TalkSendError>;
  /** The newest messages of the lane, oldest first. */
  history(limit: number): TalkMessage[];
  /** Watch the page: replies, the owner's own messages (other tabs) and stage signals. */
  subscribe(listener: (e: TalkStreamEvent) => void): () => void;
  /** The text sink of `web:` lanes: a reply goes to the watchers and to the stage. */
  sink(): TextSink;
}

/** Dependencies of {@link createTalkFront}. */
export type TalkFrontDeps = {
  owner: { id: string; name: string };
  maxMessageChars: number;
  bus: EventPublisher;
  events: EventFactory;
  messages: Pick<MessageRepository, 'listChannel'>;
  stage: StageHub;
  clock: Clock;
  logger: Logger;
};

/**
 * Create the {@link TalkFront}. Only the owner talks here: every message is the owner's,
 * private to them, in their own lane, so memory and visibility work as in their DM.
 */
export function createTalkFront(deps: TalkFrontDeps): TalkFront {
  const lane = talkLaneOf(deps.owner.id);
  const visibility = privateTo(deps.owner.id);
  const listeners = new Set<(e: TalkStreamEvent) => void>();

  const broadcast = (e: TalkStreamEvent): void => {
    for (const f of listeners) {
      try {
        f(e);
      } catch (x) {
        deps.logger.warn({ err: x }, 'talk watcher failed');
      }
    }
  };

  return {
    lane,
    send(text) {
      const t = text.trim();
      if (t === '') return err({ code: 'empty', message: 'the message is empty' });
      if (t.length > deps.maxMessageChars)
        return err({
          code: 'too_long',
          message: `longer than ${String(deps.maxMessageChars)} characters`,
        });
      const published = deps.bus.publish(
        deps.events.make({
          kind: 'message',
          source: 'web_chat',
          channel: lane,
          person: { id: deps.owner.id, name: deps.owner.name },
          text: t,
          addressed: true,
          visibility,
        }),
      );
      if (!published.ok) return err({ code: 'rejected', message: published.error.message });
      deps.stage.input(lane, { type: 'turn' });
      broadcast({
        type: 'message',
        message: { id: published.value.id, role: 'owner', text: t, time: published.value.ts },
      });
      return ok({ eventId: published.value.id });
    },
    history(limit) {
      return deps.messages.listChannel(lane, visibility, { limit }).map((m) => ({
        id: m.id,
        role: m.role === 'yuki' ? 'yuki' : 'owner',
        text: m.text,
        time: m.ts,
        ...(m.mood !== null ? { mood: m.mood } : {}),
        ...(m.expression !== null ? { expression: m.expression } : {}),
        ...(m.runId !== null ? { runId: m.runId } : {}),
      }));
    },
    subscribe(listener) {
      listeners.add(listener);
      const stop = deps.stage.subscribe(lane, (event) => {
        listener({ type: 'stage', event });
      });
      return () => {
        listeners.delete(listener);
        stop();
      };
    },
    sink() {
      return {
        kind: 'text',
        typing(channel) {
          if (channel !== lane) return () => undefined;
          deps.stage.input(lane, { type: 'run_started' });
          return () => {
            deps.stage.input(lane, { type: 'run_finished' });
          };
        },
        deliver(out) {
          // Only the owner's own lane exists; anything else under web: has no page.
          if (out.channel !== lane)
            return Promise.resolve(
              err({ code: 'unknown_channel' as const, message: `no talk page for ${out.channel}` }),
            );
          const time = deps.clock.now().toISOString();
          broadcast({
            type: 'message',
            message: {
              id: out.runId,
              role: 'yuki',
              text: out.text,
              time,
              ...(out.mood !== undefined ? { mood: out.mood } : {}),
              ...(out.expression !== undefined ? { expression: out.expression } : {}),
              runId: out.runId,
            },
          });
          deps.stage.input(lane, {
            type: 'reply',
            utteranceId: out.runId,
            text: out.text,
            ...(out.mood !== undefined ? { mood: out.mood } : {}),
            ...(out.expression !== undefined ? { expression: out.expression } : {}),
          });
          return Promise.resolve(ok({ platformMessageIds: [] }));
        },
      };
    },
  };
}

/**
 * One sink for every front: lanes under `web:` go to the talk page, everything else to the
 * platform sink (Discord, or the log sink without it).
 */
export function routeSink(platform: TextSink, talk: TextSink | undefined): TextSink {
  if (!talk) return platform;
  const pick = (channel: string): TextSink => (channel.startsWith('web:') ? talk : platform);
  return {
    kind: 'text',
    typing: (channel) => pick(channel).typing(channel),
    deliver: (out) => pick(out.channel).deliver(out),
  };
}
