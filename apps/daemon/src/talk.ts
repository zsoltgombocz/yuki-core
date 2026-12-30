import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type Clock, type Logger, type Result } from '@yuki/kernel';
import { TALK_LANE_PREFIX, talkLaneOf } from '@yuki/context';
import type { Attachment, EventFactory, EventPublisher } from '@yuki/events';
import {
  privateTo,
  type AttachmentRepository,
  type MessageRecord,
  type MessageRepository,
} from '@yuki/memory';
import type { TextSink } from '@yuki/outputs';
import type { StageEvent, StageHub } from '@yuki/stage';

/** Her replies per lane kept for speech before they are stored. */
const RECENT_UTTERANCES = 20;
/** Stored messages searched for a reply to speak. */
const UTTERANCE_LOOKBACK = 200;

/** One message of the talk page as the page shows it. */
export type TalkMessage = {
  id: string;
  /** `person`: the one talking on this page; `yuki`: her reply. */
  role: 'person' | 'yuki';
  text: string;
  time: string;
  mood?: string;
  expression?: string;
  /** How many pictures the person sent with it. */
  images?: number;
};

/** A picture sent from the page: its declared type and its bytes. */
export type TalkImage = { mime: string; bytes: Uint8Array };

/** What a watcher of the talk page receives. */
export type TalkStreamEvent =
  | { type: 'message'; message: TalkMessage }
  | { type: 'stage'; event: StageEvent }
  /** A checked piece of a reply being written; the whole reply follows as a `message` with the same id. */
  | { type: 'delta'; id: string; text: string }
  | { type: 'retract'; id: string };

/** Why a message from the page was not taken. */
export type TalkSendError = {
  code: 'empty' | 'too_long' | 'rate_limited' | 'rejected' | 'bad_image';
  message: string;
};

/** Who talks on a page: the person of a session, and the session (for its message rate). */
export type TalkSpeaker = { personId: string; name: string; sessionId: string };

/**
 * The talk page front: messages from the people who logged in with Discord in, her replies and her avatar's signals
 * out. Every person has a lane of their own (`web:talk:<person id>`), private to them like a
 * DM from them.
 */
export interface TalkFront {
  /** The talk lane of a person. */
  laneOf(personId: string): string;
  /**
   * A message a person wrote on the page, with pictures or without: published like any front's
   * message. Pictures are checked like Discord's (type, size, count) and kept privately.
   */
  send(
    speaker: TalkSpeaker,
    text: string,
    images?: readonly TalkImage[],
  ): Result<{ eventId: string }, TalkSendError>;
  /** The newest messages of a person's lane, oldest first. */
  history(personId: string, limit: number): TalkMessage[];
  /**
   * The text of one of her replies on a person's page, by the id the page got it under (live:
   * the run id; history: the message id), or undefined when it is not hers or not on that page.
   */
  utterance(personId: string, id: string): { text: string; mood?: string } | undefined;
  /** Watch a person's page: replies, their own messages (other tabs) and stage signals. */
  subscribe(personId: string, listener: (e: TalkStreamEvent) => void): () => void;
  /** The text sink of `web:talk:` lanes: a reply goes to that lane's watchers and stage. */
  sink(): TextSink;
  /**
   * A checked piece of a reply still being written (`id`: the run id), to the
   * lane's watchers only; the whole reply follows through {@link TalkFront.sink}.
   */
  delta(lane: string, id: string, text: string): void;
  /**
   * Take back the pieces of reply `id` already shown (the whole reply was held at
   * the end): the page removes them. To the lane's watchers only.
   */
  retract(lane: string, id: string): void;
  /**
   * Drop what is held in memory for a person's page (her recent replies kept for speech):
   * their data was deleted.
   */
  forget(personId: string): void;
}

/** Dependencies of {@link createTalkFront}. */
export type TalkFrontDeps = {
  maxMessageChars: number;
  /** Messages one session may send in a minute. */
  messagesPerMinute: number;
  bus: EventPublisher;
  events: EventFactory;
  messages: Pick<MessageRepository, 'listChannel'>;
  stage: StageHub;
  clock: Clock;
  logger: Logger;
  /** Pictures from the page (`perception`); absent: pictures are refused. */
  images?: {
    dir: string;
    allowedMime: readonly string[];
    maxBytes: number;
    maxPerMessage: number;
    retentionDays: number;
    attachments: Pick<AttachmentRepository, 'recordForEvent' | 'forEvent'>;
    ids: () => string;
  };
};

/** The image type the bytes really are (by their first bytes), or undefined. */
export function sniffImage(b: Uint8Array): string | undefined {
  const at = (i: number): number => b[i] ?? -1;
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif';
  const ascii = (from: number, to: number): string => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/**
 * Create the {@link TalkFront}. A message is private to the person who wrote it, in their own
 * lane, so memory and visibility work as in a DM from them; nothing of one lane reaches
 * another lane's watchers.
 */
export function createTalkFront(deps: TalkFrontDeps): TalkFront {
  const listeners = new Map<string, Set<(e: TalkStreamEvent) => void>>();
  /** Send times of the last minute, by session. */
  const sent = new Map<string, number[]>();
  /** Her newest replies by lane (id → text and mood), for speech before the message is stored. */
  const delivered = new Map<string, Map<string, { text: string; mood?: string }>>();
  const remember = (lane: string, id: string, reply: { text: string; mood?: string }): void => {
    let m = delivered.get(lane);
    if (!m) {
      m = new Map();
      delivered.set(lane, m);
    }
    m.set(id, reply);
    while (m.size > RECENT_UTTERANCES) {
      const first = m.keys().next();
      if (first.done === true) break;
      m.delete(first.value);
    }
  };

  const broadcast = (lane: string, e: TalkStreamEvent): void => {
    for (const f of listeners.get(lane) ?? []) {
      try {
        f(e);
      } catch (x) {
        deps.logger.warn({ err: x }, 'talk watcher failed');
      }
    }
  };

  /** How many pictures came with a stored message (its events' attachments). */
  const imagesOf = (personId: string, eventIds: MessageRecord['eventIds']): { images?: number } => {
    const pic = deps.images;
    if (!pic || eventIds.length === 0) return {};
    const n = eventIds.reduce(
      (sum, id) =>
        sum +
        pic.attachments.forEvent(id, privateTo(personId)).filter((a) => a.kind === 'image').length,
      0,
    );
    return n > 0 ? { images: n } : {};
  };

  const limited = (sessionId: string): boolean => {
    const now = deps.clock.nowMs();
    const recent = (sent.get(sessionId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= deps.messagesPerMinute) {
      sent.set(sessionId, recent);
      return true;
    }
    recent.push(now);
    sent.set(sessionId, recent);
    if (sent.size > 1000)
      for (const [k, v] of sent) if (v.every((t) => now - t >= 60_000)) sent.delete(k);
    return false;
  };

  return {
    laneOf: talkLaneOf,
    send(speaker, text, images = []) {
      const t = text.trim();
      if (t === '' && images.length === 0)
        return err({ code: 'empty', message: 'the message is empty' });
      const pic = deps.images;
      if (images.length > 0) {
        if (!pic) return err({ code: 'bad_image', message: 'pictures are not taken here' });
        if (images.length > pic.maxPerMessage)
          return err({
            code: 'bad_image',
            message: `at most ${String(pic.maxPerMessage)} pictures a message`,
          });
        for (const im of images) {
          if (im.bytes.length > pic.maxBytes)
            return err({ code: 'bad_image', message: 'a picture is too large' });
          // The bytes decide, not the declared type: only the image types the config allows.
          const real = sniffImage(im.bytes);
          if (real === undefined || real !== im.mime || !pic.allowedMime.includes(real))
            return err({ code: 'bad_image', message: 'not a picture of an accepted type' });
        }
      }
      if (t.length > deps.maxMessageChars)
        return err({
          code: 'too_long',
          message: `longer than ${String(deps.maxMessageChars)} characters`,
        });
      if (limited(speaker.sessionId))
        return err({
          code: 'rate_limited',
          message: `at most ${String(deps.messagesPerMinute)} messages a minute`,
        });
      const lane = talkLaneOf(speaker.personId);
      const attachments: Attachment[] = [];
      if (pic && images.length > 0) {
        mkdirSync(pic.dir, { recursive: true });
        for (const im of images) {
          const sha256 = createHash('sha256').update(im.bytes).digest('hex');
          const storagePath = join(pic.dir, sha256);
          if (!existsSync(storagePath)) writeFileSync(storagePath, im.bytes, { mode: 0o600 });
          attachments.push({
            id: pic.ids(),
            kind: 'image',
            mime: im.mime,
            bytes: im.bytes.length,
            sha256,
            storagePath,
          });
        }
      }
      const published = deps.bus.publish(
        deps.events.make({
          kind: 'message',
          source: 'web_chat',
          channel: lane,
          person: { id: speaker.personId, name: speaker.name },
          ...(t !== '' ? { text: t } : {}),
          addressed: true,
          visibility: privateTo(speaker.personId),
          attachments,
        }),
      );
      if (!published.ok) return err({ code: 'rejected', message: published.error.message });
      if (pic && attachments.length > 0)
        pic.attachments.recordForEvent(published.value, { retentionDays: pic.retentionDays });
      deps.stage.input(lane, { type: 'turn' });
      broadcast(lane, {
        type: 'message',
        message: {
          id: published.value.id,
          role: 'person',
          text: t,
          time: published.value.ts,
          ...(attachments.length > 0 ? { images: attachments.length } : {}),
        },
      });
      return ok({ eventId: published.value.id });
    },
    history(personId, limit) {
      return deps.messages
        .listChannel(talkLaneOf(personId), privateTo(personId), { limit })
        .map((m) => ({
          id: m.id,
          role: m.role === 'yuki' ? 'yuki' : 'person',
          text: m.text,
          time: m.ts,
          ...(m.mood !== null ? { mood: m.mood } : {}),
          ...(m.expression !== null ? { expression: m.expression } : {}),
          ...imagesOf(personId, m.eventIds),
        }));
    },
    utterance(personId, id) {
      const lane = talkLaneOf(personId);
      const recent = delivered.get(lane)?.get(id);
      if (recent !== undefined) return recent;
      const m = deps.messages
        .listChannel(lane, privateTo(personId), { limit: UTTERANCE_LOOKBACK })
        .find((x) => x.role === 'yuki' && (x.id === id || x.runId === id));
      return m === undefined
        ? undefined
        : { text: m.text, ...(m.mood !== null ? { mood: m.mood } : {}) };
    },
    subscribe(personId, listener) {
      const lane = talkLaneOf(personId);
      let set = listeners.get(lane);
      if (!set) {
        set = new Set();
        listeners.set(lane, set);
      }
      set.add(listener);
      const stop = deps.stage.subscribe(lane, (event) => {
        listener({ type: 'stage', event });
      });
      return () => {
        const s = listeners.get(lane);
        s?.delete(listener);
        if (s?.size === 0) listeners.delete(lane);
        stop();
      };
    },
    delta(lane, id, text) {
      if (!lane.startsWith(TALK_LANE_PREFIX) || lane === TALK_LANE_PREFIX) return;
      broadcast(lane, { type: 'delta', id, text });
    },
    retract(lane, id) {
      if (!lane.startsWith(TALK_LANE_PREFIX) || lane === TALK_LANE_PREFIX) return;
      broadcast(lane, { type: 'retract', id });
    },
    forget(personId) {
      delivered.delete(talkLaneOf(personId));
    },
    sink() {
      return {
        kind: 'text',
        typing(channel) {
          if (!channel.startsWith(TALK_LANE_PREFIX)) return () => undefined;
          deps.stage.input(channel, { type: 'run_started' });
          return () => {
            deps.stage.input(channel, { type: 'run_finished' });
          };
        },
        deliver(out) {
          // Only talk lanes have a page; anything else under web: has none.
          if (!out.channel.startsWith(TALK_LANE_PREFIX) || out.channel === TALK_LANE_PREFIX)
            return Promise.resolve(
              err({ code: 'unknown_channel' as const, message: `no talk page for ${out.channel}` }),
            );
          const lane = out.channel;
          const time = deps.clock.now().toISOString();
          remember(lane, out.runId, {
            text: out.text,
            ...(out.mood !== undefined ? { mood: out.mood } : {}),
          });
          broadcast(lane, {
            type: 'message',
            message: {
              id: out.runId,
              role: 'yuki',
              text: out.text,
              time,
              ...(out.mood !== undefined ? { mood: out.mood } : {}),
              ...(out.expression !== undefined ? { expression: out.expression } : {}),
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
