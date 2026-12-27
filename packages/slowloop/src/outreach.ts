import { z } from 'zod';

/** The kinds of outreach. */
export const OUTREACH_KINDS = ['follow_up', 'check_in', 'ask_opinion', 'share', 'content'] as const;
/** An outreach kind. */
export type OutreachKind = (typeof OUTREACH_KINDS)[number];

/** What one outreach is about; travels in `proactive_request.meta.outreach`. */
export type OutreachPlan = {
  kind: OutreachKind;
  /** follow_up: the open thread to ask about. */
  thread?: { id: string; text: string };
  /** share: the share pool item. */
  share?: { id: string; item: string; why: string; url?: string };
  /** content (the owner only): the item of her content hub that waits for them. */
  content?: { id: string; title: string; status: string };
};

/** One past outreach to a person, kept in the heartbeat state (last {@link KEEP_OUTREACH_HISTORY}). */
export const outreachHistorySchema = z.object({
  kind: z.enum(OUTREACH_KINDS),
  at: z.string(),
  /** The thread or share item it used. */
  ref: z.string().optional(),
});
/** One past outreach. */
export type OutreachHistoryEntry = z.infer<typeof outreachHistorySchema>;

/** Outreach history entries kept per person. */
export const KEEP_OUTREACH_HISTORY = 12;

/** Config of the share rule (`slowloop.outreach`). */
export type OutreachConfig = { share_max_ratio: number; share_window: number };

/**
 * Whether a share is allowed now: never two in a row, and
 * shares at most `share_max_ratio` of the last `share_window` outreaches,
 * this one included (0.25 of 4: none in the previous three).
 */
export function shareAllowed(
  history: readonly OutreachHistoryEntry[],
  config: OutreachConfig,
): boolean {
  if (history.at(-1)?.kind === 'share') return false;
  const previous = history.slice(-(config.share_window - 1));
  const shares = previous.filter((h) => h.kind === 'share').length + 1;
  return shares / config.share_window <= config.share_max_ratio + 1e-9;
}

/** What Yuki may choose for one person this hour. */
export type OutreachOptions = {
  /** The kinds allowed now; check_in and ask_opinion always are. */
  kinds: OutreachKind[];
  /** The newest open thread not followed up yet (follow_up). */
  thread?: { id: string; text: string };
  /** The next share pool item, when the share rule allows one (share). */
  share?: { id: string; item: string; why: string; url?: string };
  /** Open threads not followed up yet. */
  openThreads: number;
  /** An item of her content hub not named to them yet (content; the owner only). */
  content?: { id: string; title: string; status: string };
};

/**
 * The outreach kinds open to Yuki for one person: a follow-up
 * while an open thread has not been followed up yet; a share while the pool
 * has an item and {@link shareAllowed}; a check-in or an opinion question
 * always.
 */
export function outreachOptions(input: {
  history: readonly OutreachHistoryEntry[];
  /** Open, unexpired threads of the person, newest first. */
  threads: readonly { id: string; text: string }[];
  /** The next share pool item, if any. */
  share?: { id: string; item: string; why: string; url?: string };
  /** An item of her content hub waiting for this person (the owner), not named to them yet. */
  content?: { id: string; title: string; status: string };
  config: OutreachConfig;
}): OutreachOptions {
  const followed = new Set(
    input.history.filter((h) => h.kind === 'follow_up').flatMap((h) => (h.ref ? [h.ref] : [])),
  );
  const open = input.threads.filter((t) => !followed.has(t.id));
  const thread = open[0];
  const share = input.share && shareAllowed(input.history, input.config) ? input.share : undefined;
  return {
    kinds: [
      ...(thread ? (['follow_up'] as const) : []),
      'check_in',
      'ask_opinion',
      ...(share ? (['share'] as const) : []),
      ...(input.content ? (['content'] as const) : []),
    ],
    ...(thread ? { thread } : {}),
    ...(share ? { share } : {}),
    ...(input.content ? { content: input.content } : {}),
    openThreads: open.length,
  };
}

/** Why a chosen kind was not taken as it was. */
export type OutreachKindRule = 'no_open_thread' | 'share_rule' | 'no_content';

/**
 * Code's check of the kind Yuki chose: an allowed kind is kept
 * with its thread or share item; a follow-up without an open thread or a share
 * the rule forbids becomes a check-in, and the rule is reported.
 */
export function planOutreach(
  kind: OutreachKind,
  options: OutreachOptions,
): { plan: OutreachPlan; rule?: OutreachKindRule } {
  if (kind === 'follow_up')
    return options.thread
      ? { plan: { kind, thread: options.thread } }
      : { plan: { kind: 'check_in' }, rule: 'no_open_thread' };
  if (kind === 'share')
    return options.share
      ? { plan: { kind, share: options.share } }
      : { plan: { kind: 'check_in' }, rule: 'share_rule' };
  if (kind === 'content')
    return options.content
      ? { plan: { kind, content: options.content } }
      : { plan: { kind: 'check_in' }, rule: 'no_content' };
  return { plan: { kind } };
}
