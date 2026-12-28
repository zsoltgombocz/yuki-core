import type { AppError, PERCEPT_SOURCES, Result } from '@yuki/kernel';
import type { Modality, Percept } from '@yuki/memory';
import type { ReplyDelta } from '@yuki/agent';
import type { FrontSource, Visibility, YukiEvent } from '@yuki/events';

export type { LatencyClass, Modality, Percept } from '@yuki/memory';

/**
 * The source of a percept: one sense. The fronts that exist today map onto
 * `discord_text`, `discord_dm`, `web_talk` and `voice`; later senses add their
 * own (`twitch_chat`, `vision`, `timer`, `tool`).
 */
export type PerceptSource = (typeof PERCEPT_SOURCES)[number];

/** A streamed piece of a reply (the agent's type: one definition). */
export type { ReplyDelta } from '@yuki/agent';

/** A reply as a stream of deltas (the fast path streams; a whole text is one delta). */
export type ReplyStream = AsyncIterable<ReplyDelta>;

/**
 * A sense: turns something in the world (a chat, a microphone, a screen) into
 * percepts. Adding Twitch or vision means adding one of these.
 */
export interface SenseAdapter {
  /** The percept source it emits. */
  source: string;
  start(emit: (p: Percept) => void): Promise<void>;
  stop(): Promise<void>;
}

/**
 * What an act adapter delivered: the platform message id (empty when the
 * platform has none), the text actually said, and whether the platform queued
 * it for later (then it is stored once it is out, not by the caller).
 */
export type ActDelivered = { messageId: string; deliveredText: string; queued?: boolean };

/** How to store a reply once it is out: the session, the label of the stored message, the events it answers. */
export type ActRecord = {
  sessionId: string;
  eventIds: string[];
  /** Read when the reply is handed over, so a label made stricter during the run counts. */
  label: () => Visibility;
};

/** One output for an act adapter. Exactly one of `text` and `stream` is given. */
export type ActSend = {
  lane: string;
  /** The run that wrote it. */
  runId: string;
  /**
   * Who will see it. A public output passes the output guard before it leaves:
   * a whole text once, a stream clause by clause (everything said so far).
   */
  audience: Visibility;
  text?: string;
  stream?: ReplyStream;
  refs?: Percept['refs'];
  /** The event it answers, for a platform that shows replies to a message. */
  replyToEventId?: string;
  record?: ActRecord;
  /**
   * The lane's interrupt (barge-in), for an act that keeps working after the
   * stream ended (speech still playing): it stops at once when this aborts.
   */
  signal?: AbortSignal;
  /**
   * Told when the reply reaches a stage the act alone sees (its first piece
   * handed to the voice or the page, its first audio out): for latency logs.
   */
  onStage?: (stage: ActStage) => void;
};

/** A moment of a streamed reply only the act sees. */
export type ActStage = 'first_clause' | 'first_audio';

/**
 * An act: sends her output somewhere (a Discord message, the talk page's
 * voice). A streaming target passes it on clause by clause, a text target
 * collects the stream first.
 */
export interface ActAdapter {
  /** The target it serves: the lane prefix (`discord`, `web`) or a sink name. */
  target: string;
  send(a: ActSend): Promise<Result<ActDelivered, AppError>>;
}

/** Where every sense's percepts meet. */
export interface PerceptBus {
  /** Hand a percept to every subscriber (a failing subscriber never stops the others). */
  emit(p: Percept): void;
  /** Subscribe; returns the unsubscribe function. */
  subscribe(fn: (p: Percept) => void): () => void;
  /** Start sense adapters: each emits into this bus. */
  attach(adapter: SenseAdapter): Promise<void>;
  /** Stop every attached sense adapter. */
  stop(): Promise<void>;
  /** The attached adapters' sources (for the health page). */
  senses(): string[];
}

/** Create the {@link PerceptBus}. `onError` hears a subscriber that threw. */
export function createPerceptBus(onError?: (e: unknown) => void): PerceptBus {
  const subs = new Set<(p: Percept) => void>();
  const adapters: SenseAdapter[] = [];
  const bus: PerceptBus = {
    emit(p) {
      for (const fn of subs) {
        try {
          fn(p);
        } catch (e) {
          onError?.(e);
        }
      }
    },
    subscribe(fn) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    async attach(adapter) {
      adapters.push(adapter);
      await adapter.start((p) => {
        bus.emit(p);
      });
    },
    async stop() {
      for (const a of adapters.splice(0)) await a.stop();
    },
    senses: () => adapters.map((a) => a.source),
  };
  return bus;
}

/** The percept source of a front: today's fronts keep their event sources. */
export function perceptSourceOf(front: FrontSource): PerceptSource {
  switch (front) {
    case 'discord_dm':
      return 'discord_dm';
    case 'discord_channel':
      return 'discord_text';
    case 'discord_voice':
      return 'voice';
    case 'twitch_chat':
      return 'twitch_chat';
    case 'web_chat':
      return 'web_talk';
    case 'internal':
      return 'timer';
  }
}

/**
 * The percept of a stored event (a message, a presence change, a reaction);
 * other kinds are not perceptions. The speaker of a front event is
 * established by the platform (Discord) or the talk page's session.
 */
export function perceptOf(event: YukiEvent): Percept | undefined {
  const modality: Modality | undefined =
    event.kind === 'message'
      ? event.source === 'discord_voice'
        ? 'speech'
        : 'text'
      : event.kind === 'presence'
        ? 'presence'
        : event.kind === 'reaction'
          ? 'reaction'
          : undefined;
  if (modality === undefined) return undefined;
  const source = perceptSourceOf(event.source);
  const text =
    event.kind === 'presence'
      ? event.meta.action
      : event.kind === 'reaction'
        ? event.meta.emoji
        : (event.text ?? '');
  return {
    id: event.id,
    source,
    lane: event.channel,
    personId: event.person?.id ?? null,
    identity: event.person === undefined ? 'none' : source === 'web_talk' ? 'session' : 'platform',
    modality,
    latencyClass:
      source === 'voice' ? 'realtime' : event.kind === 'message' ? 'conversational' : 'background',
    final: true,
    text,
    refs: [{ type: 'event', id: event.id }],
    audience: event.visibility,
    at: event.ts,
  };
}
