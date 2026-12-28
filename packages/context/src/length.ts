/**
 * How long a reply should be: a short guide sized to the message she answers,
 * so a two-word message does not get two paragraphs back. It guides her; it
 * does not cut anything (an over-long reply is caught after it is written).
 */

/** Up to this many characters a message counts as short. */
export const SHORT_MESSAGE_CHARS = 60;
/** Up to this many characters a message counts as medium. */
export const MEDIUM_MESSAGE_CHARS = 200;

/** The visible length of a message: whitespace runs count once. */
export function messageLength(text: string): number {
  return text.replace(/\s+/g, ' ').trim().length;
}

/**
 * The length guide for a reply to `said`, in plain words. A short message gets
 * one or two short sentences (a short question a little more), a medium one
 * about as much as it said, a long one the room it needs within two short
 * paragraphs.
 */
export function lengthGuide(said: string): string {
  const n = messageLength(said);
  if (n <= SHORT_MESSAGE_CHARS)
    return said.includes('?')
      ? 'Their message is short: answer in two or three short sentences at most.'
      : 'Their message is short: answer in one or two short sentences.';
  if (n <= MEDIUM_MESSAGE_CHARS)
    return 'Answer in about as many words as they wrote: a few sentences, one paragraph at most.';
  return 'Take the room their message needs, but keep it to one or two short paragraphs.';
}
