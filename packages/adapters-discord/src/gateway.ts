import type { PresenceActivity } from './presence.js';
import type { DiscordVoiceGateway } from './voice/voice-gateway.js';
/** An attachment on an incoming Discord message. */
export type IncomingAttachment = {
  name: string;
  contentType: string | null;
  size: number;
  url: string;
};

/** An incoming Discord message, reduced to what the adapter needs. */
export type IncomingMessage = {
  id: string;
  channelId: string;
  isDm: boolean;
  author: { id: string; displayName: string; bot: boolean };
  content: string;
  /** The bot user is @-mentioned. */
  mentionsBot: boolean;
  replyToMessageId: string | null;
  /** The message replies to one of the bot's messages. */
  replyToBot: boolean;
  attachments: IncomingAttachment[];
};

/** A reaction added to or removed from a message. */
export type IncomingReaction = {
  messageId: string;
  channelId: string;
  isDm: boolean;
  user: { id: string; displayName: string; bot: boolean };
  emoji: string;
  removed: boolean;
  /** The reacted message was written by the bot. */
  onBotMessage: boolean;
};

/** Someone started typing (Discord TYPING_START). */
export type IncomingTyping = {
  channelId: string;
  isDm: boolean;
  user: { id: string; bot: boolean };
};

/** A file sent with a message (a picture she made). */
export type OutgoingFile = { name: string; bytes: Buffer };

/** Where to send. */
export type SendTarget = { kind: 'dm'; userId: string } | { kind: 'channel'; channelId: string };

/** A send that hit a rate limit; `retryAfterMs` tells when to retry. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`rate limited for ${String(retryAfterMs)} ms`);
  }
}

/**
 * The slice of Discord the adapter uses. The production implementation wraps
 * discord.js; tests use a fake (contract tests).
 */
export interface DiscordGateway {
  /** Connect; resolves with the bot's user id. */
  login(): Promise<string>;
  destroy(): Promise<void>;
  onMessage(handler: (m: IncomingMessage) => void): void;
  onReaction(handler: (r: IncomingReaction) => void): void;
  onTyping(handler: (t: IncomingTyping) => void): void;
  /** Presence updates (only when presence is enabled; activities carry no times). */
  onPresence?(
    handler: (p: { userId: string; bot: boolean; activities: PresenceActivity[] }) => void,
  ): void;
  /** Send one message (≤ 2000 chars), with files when given; returns its id. */
  send(
    target: SendTarget,
    content: string,
    replyTo?: string,
    files?: readonly OutgoingFile[],
  ): Promise<string>;
  typing(target: SendTarget): Promise<void>;
  /** Download an attachment, at most `maxBytes`; rejects when larger. */
  download(url: string, maxBytes: number): Promise<Buffer>;
  /** Voice channels (only when the gateway was created with voice on). */
  voice?(): DiscordVoiceGateway;
}
