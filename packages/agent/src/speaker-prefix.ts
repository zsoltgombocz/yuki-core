/**
 * A transcript-style speaker label: `[21:06] Yuki:`, `21:06 Yuki:`,
 * `**Yuki:**` or a bare `Yuki:`, at the start of a line.
 */
const LEADING =
  /^[ \t]*(?:\[\s*\d{1,2}:\d{2}(?::\d{2})?\s*\][ \t]*|\d{1,2}:\d{2}(?::\d{2})?[ \t]+)?(?:\*\*)?yuki(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*/i;
/** A timestamped Yuki label at the start of any later line. */
const LINE_STAMPED =
  /^[ \t]*(?:\[\s*\d{1,2}:\d{2}(?::\d{2})?\s*\][ \t]*|\d{1,2}:\d{2}(?::\d{2})?[ \t]+)(?:\*\*)?yuki(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*/gim;

/**
 * Remove a speaker label the model copied from the transcript format of its
 * context (seen from Gemma in a public lane: `[21:06] Yuki: …`). The label at
 * the very start goes in any form; on later lines only the timestamped form
 * goes, so prose that merely starts a line with "Yuki:" is left alone.
 */
export function stripSpeakerPrefix(text: string): string {
  return text.replace(LEADING, '').replace(LINE_STAMPED, '');
}
