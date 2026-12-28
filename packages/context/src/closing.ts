/**
 * Closing: whether the person is
 * leaving the conversation is decided by a utility-model classifier (in
 * `@yuki/agent`), not by keywords. The builder only applies the verdict: a
 * leaving person gets a short, warm reply with no new topic and no "on your
 * mind" item; otherwise Yuki never winds the conversation down herself (and
 * is not pushed to add a question or a topic to keep it going).
 */

import { dataBlock } from './wrap.js';

/** The classifier's verdict as the builder uses it (after the confidence threshold). */
export type ClosingVerdict = {
  /** The person is leaving now (goodbye, sleep, starting something that ends the chat). */
  leaving: boolean;
  /** What they are going to do, in a few words ("shower and GTA"), if they said. */
  activity?: string;
};

/**
 * The instruction for a closing turn. The activity is the person's words as
 * the classifier read them, so it goes in a data block.
 */
export function closingInstruction(name: string, activity?: string): string {
  return [
    `${name} is leaving the conversation now.`,
    activity !== undefined && activity.trim() !== ''
      ? `What they are going to do: ${dataBlock('message', { kind: 'closing' }, activity.trim())}.`
      : '',
    'Reply short and warm, and open no new topic: no news, nothing you found or want to share, no new question. Answer what they said; do not send them off or tell them to rest, sleep or get going.',
  ]
    .filter((s) => s !== '')
    .join(' ');
}

/**
 * The standing rule when the person is not leaving (a real case: Yuki said
 * "anyway, i'll let you get back to whatever you're doing! catch you later"
 * with no goodbye from the person).
 */
export const NO_SELF_CLOSING =
  'Do not wrap the conversation up or say goodbye yourself ("I\'ll let you get back to…", "catch you later", "talk soon") unless they say they are leaving: ending it is theirs. You do not need a question or a new topic to keep it going; a short answer is enough.';
