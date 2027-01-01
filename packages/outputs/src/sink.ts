import type { AppError, ChannelId, EventId, Result } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import type { Mood } from '@yuki/persona';

/** One reply to deliver. */
export type YukiOutput = {
  runId: string;
  channel: ChannelId;
  /** Who will see it. Public outputs pass the output guard first. */
  audience: Visibility;
  text: string;
  mood?: Mood;
  /** The expression code added to `text` by code; stored with the message. */
  expression?: string;
  replyToEventId?: EventId;
  /**
   * Pictures to send with it (workspace media paths, checked before): a front that can send
   * files sends them with the message and reports them in {@link Delivered.attached}; one
   * that cannot sends the text alone.
   */
  attachments?: readonly string[];
  /**
   * How to store the reply once it is delivered (a reply delivered late by
   * the outbox is stored then). Absent for command replies.
   */
  record?: DeliveryRecord;
};

/** What the turn runner needs to store a delivered reply. */
export type DeliveryRecord = {
  sessionId: string;
  /** The stored message's visibility (the run taint joined with the audience). */
  label: Visibility;
  eventIds: string[];
  /** A proactive message: also noted in Today when delivered. */
  proactive?: { origin: 'self' | 'requested'; personId: string; personName: string };
};

/** Why delivery failed. */
export type OutputError = AppError<
  'held_by_guard' | 'no_guard' | 'unknown_channel' | 'send_failed'
> & {
  /** A transient failure (network, timeout, 5xx): the outbox retries it. */
  retryable?: boolean;
  /** Chunks delivered before the failure, and the text still to send. */
  partial?: { platformMessageIds: string[]; remainingText: string };
};

/**
 * What was delivered. `queued`: not yet; the outbox will deliver it in order
 * and report it through its `onDelivered`.
 */
export type Delivered = {
  platformMessageIds: string[];
  queued?: boolean;
  /** The pictures that actually went with the message (absent: none). */
  attached?: string[];
};

/** An output sink. */
export interface OutputSink {
  readonly kind: 'text' | 'speech' | 'stage';
  deliver(out: YukiOutput): Promise<Result<Delivered, OutputError>>;
}

/** A text sink that can show a typing indicator. */
export interface TextSink extends OutputSink {
  readonly kind: 'text';
  /** Start a typing indicator in a channel; returns the function that stops it. */
  typing(channel: ChannelId): () => void;
}
