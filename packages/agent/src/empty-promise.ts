/** An action a reply can announce, and the tools that would carry it out. */
type ActionRule = { kind: 'look_up' | 'remember' | 'remind'; re: RegExp; tools: readonly string[] };

/** Someone saying they will do it: "let me", "i'll", "i'm gonna", … (lowercase i and no apostrophe too). */
const WILL = String.raw`(?:let\s+me|lemme|i\s*'?\s*ll|i\s+will|i\s*'?\s*m\s+(?:gonna|going\s+to)|gonna)\s+(?:just\s+|quickly\s+|quick\s+)?`;

const RULES: readonly ActionRule[] = [
  {
    kind: 'look_up',
    re: new RegExp(
      String.raw`\b${WILL}(?:check|look\s+(?:it\s+|that\s+|this\s+)?up|look\s+into|search|google|find\s+out)\b`,
      'i',
    ),
    tools: ['web_search', 'web_fetch', 'memory_search', 'conversation_lookup', 'notes_read'],
  },
  {
    kind: 'remember',
    re: new RegExp(
      String.raw`\b${WILL}(?:remember|make\s+a\s+note|note\s+(?:it|that|this)\s+down|save\s+(?:it|that|this))\b`,
      'i',
    ),
    tools: ['remember', 'memory_update', 'today_log', 'journal_write', 'notes_write'],
  },
  {
    kind: 'remind',
    re: new RegExp(String.raw`\b${WILL}(?:remind|ping|poke|nudge|text|message)\s+you\b`, 'i'),
    tools: ['schedule_once', 'send_message'],
  },
];

/** A reply that announces an action no tool call of the run carried out. */
export type EmptyPromise = {
  kind: ActionRule['kind'];
  /** The announcing words, as written. */
  phrase: string;
  /** The tools (offered in this run) that would have done it. */
  expected: string[];
};

/**
 * Find an announced action without a matching tool call (empty
 * promise guard): "let me check" with no lookup tool called, "i'll remember"
 * with no memory write, "i'll remind you" with nothing scheduled. Only
 * actions whose tools are offered in the run count.
 */
export function detectEmptyPromise(
  text: string,
  calledTools: readonly string[],
  offeredTools: readonly string[],
): EmptyPromise | undefined {
  for (const rule of RULES) {
    const expected = rule.tools.filter((t) => offeredTools.includes(t));
    if (expected.length === 0) continue;
    if (expected.some((t) => calledTools.includes(t))) continue;
    const m = rule.re.exec(text);
    if (m) return { kind: rule.kind, phrase: m[0].trim(), expected };
  }
  return undefined;
}

/** The correction note sent with the retry after an empty promise. */
export function emptyPromiseNote(p: EmptyPromise): string {
  return (
    `[system check] Your reply says "${p.phrase}" but you did not call a tool for it. ` +
    `Call ${p.expected.join(' or ')} now, then write your reply. If you are not going to do it, ` +
    'do not say that you will.'
  );
}
