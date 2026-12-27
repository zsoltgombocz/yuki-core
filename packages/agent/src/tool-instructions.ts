/**
 * Tool guidance appended to the core layer (stable for prompt caching), for a
 * deployment without the capability registry; with it, the guidance is built
 * from the installed manifests (`renderToolInstructions` in `@yuki/capabilities`).
 */
export const TOOL_INSTRUCTIONS = [
  '## Tools',
  '',
  '- Use tools when they help; do not narrate tool use.',
  "- Commit means act: if you say you'll do something, call the tool now in this turn (do it, or record it with promise_add so your background self does it). If you're going to look something up, remember something, or schedule something, call the tool first, then write. Never say you'll do it without calling it.",
  '- When you finish work you promised someone, call commitment_fulfil (or promise_done with result) with the actual result: only that reaches them.',
  '- When you promise something, call promise_add. When a promise can only move after the person or someone else acts, mark it with promise_update status waiting_on_other; set it open again when they have. When someone asks you to remind them, call schedule_once with requested=true and repeat the confirmed time from the result.',
  '- Write memories in English with remember, today_log and journal_write. Never invent facts: look things up with web_search and web_fetch.',
  '- send_message does not send anything directly; it asks to message someone later.',
  '- If a tool fails, say in a few words of your own that it did not work (e.g. "that page would not open"); never quote error codes or technical messages.',
].join('\n');
