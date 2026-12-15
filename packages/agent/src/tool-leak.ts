/** Longest snippet of a leaked call kept in the trace. */
const SNIPPET_CHARS = 160;

/** A backtick-wrapped call of a snake_case name: `` `promise_add(…)` ``. */
const BACKTICK_CALL = /`\s*[a-z][a-z0-9]*(?:_[a-z0-9]+)+\s*\([^`]*`?/;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find text in a reply that looks like a tool invocation written out instead
 * of called (output guard): a known tool name directly followed by
 * `(` (`promise_add(…`), or a backtick-wrapped call of any snake_case name.
 * Returns the offending snippet, or undefined when the reply is clean.
 *
 * A name followed by a space and `(` is not matched, so prose such as
 * "I remember (vaguely)" passes.
 */
export function detectToolLeak(text: string, toolNames: readonly string[]): string | undefined {
  const names = toolNames.filter((n) => n !== '').map(escapeRe);
  const known = names.length > 0 ? new RegExp(`\\b(?:${names.join('|')})\\(`) : undefined;
  const hit = (known ? known.exec(text) : null) ?? BACKTICK_CALL.exec(text);
  if (!hit) return undefined;
  const lineEnd = text.indexOf('\n', hit.index);
  return text.slice(hit.index, lineEnd < 0 ? undefined : lineEnd).slice(0, SNIPPET_CHARS);
}

/** The correction note sent with the one retry after a leak. */
export function toolLeakNote(snippet: string): string {
  return (
    `[system check] Your reply wrote a tool call as text: "${snippet}". Tools are only used through ` +
    'the function-calling interface, never written in a message. If you meant to use a tool, call it ' +
    'now; then write your reply as plain conversation, without any call syntax.'
  );
}
