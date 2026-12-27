import type { ChannelId, Config, EventId, PersonId } from '@yuki/kernel';
import type { ReplyChannel } from './reply-stream.js';
import type { SourcePolicy } from './source-policy.js';
import type {
  Attachment,
  FrontSource,
  OutreachMeta,
  PersonRef,
  Visibility,
  YukiEvent,
} from '@yuki/events';

/** What a turn asks the runner to do. */
export type TurnKind = 'message' | 'proactive' | 'enrichment';

/** Proactive details of a `proactive` turn. */
export type ProactiveTurnInfo = {
  origin: 'self' | 'requested';
  /** One or more merged reasons (deferred requests for one person become one turn). */
  reasons: string[];
  drafts: string[];
  requestedBy?: PersonId;
  reminderIds: string[];
  late: boolean;
  /** What each merged heartbeat outreach is about. */
  outreach?: OutreachMeta[];
};

/**
 * A unit of work for one lane: one or more aggregated events.
 * The orchestrator never calls the model; it hands turns to a {@link TurnRunner}.
 */
export type Turn = {
  id: string;
  kind: TurnKind;
  lane: ChannelId;
  source: FrontSource;
  /** Speaker of a message turn; recipient of a proactive turn. */
  person?: PersonRef;
  addressed: boolean;
  /** Visibility of the turn's input. */
  visibility: Visibility;
  /** Merged text: source texts joined with line breaks. */
  text: string;
  attachments: Attachment[];
  eventIds: EventId[];
  events: YukiEvent[];
  /** Time of the first event (ms). */
  tsMs: number;
  /** `null` = never expires. */
  expiresAtMs: number | null;
  /** `base(source, addressed)`. */
  basePriority: number;
  /** False: store as context only, do not answer (unaddressed public, budget stop). */
  respond: boolean;
  /** Budget stop: write one apology in this lane today. */
  budgetApology?: boolean;
  proactive?: ProactiveTurnInfo;
  /** For enrichment turns: summary of the finished sub-task. */
  enrichment?: { causation: EventId; summary: string };
  /**
   * Set by the runner right before it sends the reply. From then on a new
   * message from the same person can no longer supersede the turn.
   */
  delivering?: boolean;
  /** Set by the orchestrator when it aborts the turn for a newer message of the same person. */
  superseded?: boolean;
  /** The policy of the sense the turn came from (guard and context profile for the runner). */
  policy?: SourcePolicy;
  /**
   * Streaming delivery through the lane's act adapter, when one is registered:
   * the runner hands it a reply stream (or a whole text as the fallback). The
   * lane's interrupt cuts it off; only the delivered text counts as said.
   */
  reply?: ReplyChannel;
  /** Set by the runner once the reply is out: the stored message id and the text said. */
  delivered?: { messageId: string; text: string };
  /** A group channel's room turn: why it started, who is in the room. */
  room?: {
    trigger: 'mention' | 'question' | 'topic' | 'lull' | 'silence' | 'continuation';
    participants: PersonRef[];
    /** She answered only this person lately while others wrote: turn to the room. */
    fairness?: PersonId;
    /**
     * More than one person wrote the lines of this turn, or nobody asked for it (a lull,
     * a silence, a continuation): its `person` is only a reference, never the author of a
     * request, so tools that act for the person asking get no author.
     */
    mixed?: boolean;
  };
};

/** How the runner finished a turn. */
export type TurnOutcome = {
  status: 'replied' | 'no_reply' | 'context_only' | 'failed' | 'aborted';
  error?: string;
  /** The delivered message (from the runner, or the turn's `delivered`). */
  messageId?: string;
  /** The text actually said (an interrupted reply holds only its delivered part). */
  deliveredText?: string;
};

/** Runs a turn: context → agent → outputs. Implemented by the daemon. */
export interface TurnRunner {
  run(turn: Turn, signal: AbortSignal): Promise<TurnOutcome>;
}

/** `base(source, addressed)`: the base priority of a turn. */
export function basePriority(source: FrontSource, addressed: boolean): number {
  // The owner's talk page is a private conversation like a DM.
  if (source === 'discord_dm' || source === 'web_chat') return 1.0;
  if (source === 'internal') return 0.5;
  return addressed ? 0.8 : 0.3;
}

/** `ttl(source, addressed)` in ms from config; `null` = never. DMs never expire. */
export function ttlMs(
  ttl: Config['orchestrator']['ttl_seconds'],
  source: FrontSource,
  addressed: boolean,
): number | null {
  const s = ((): number | null => {
    switch (source) {
      case 'discord_dm':
      case 'web_chat':
      case 'internal':
        return null;
      case 'discord_channel':
        return addressed ? ttl.discord_channel_mention : ttl.discord_channel;
      case 'twitch_chat':
        return addressed ? ttl.twitch_chat_addressed : ttl.twitch_chat;
      case 'discord_voice':
        return ttl.voice_utterance;
    }
  })();
  return s === null ? null : s * 1000;
}

/** `priority = base × relevance × freshness`; relevance is 1 in v1. */
export function priorityAt(
  turn: Pick<Turn, 'basePriority' | 'tsMs' | 'expiresAtMs'>,
  nowMs: number,
  relevance = 1,
): number {
  let freshness = 1;
  if (turn.expiresAtMs !== null) {
    const span = turn.expiresAtMs - turn.tsMs;
    freshness = span <= 0 ? 0 : Math.max(0, Math.min(1, (turn.expiresAtMs - nowMs) / span));
  }
  return turn.basePriority * relevance * freshness;
}
