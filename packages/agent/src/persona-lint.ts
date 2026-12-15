import { BUILTIN_TOOL_NAMES } from './tools/index.js';

/** A tool-like name in a persona file that no tool has. */
export type UnknownToolMention = { file: string; name: string; line: number };

/** `snake_case` with at least one underscore, the shape of every tool name. */
const TOOL_SHAPE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

/**
 * Tool names in persona text that do not exist: a persona that
 * tells Yuki to call `set_reminder` when the tool is `schedule_once` teaches
 * her to fail. A mention is a backticked `snake_case` word, or a `snake_case`
 * word directly followed by `(`. `known` defaults to the built-in tools.
 */
export function unknownToolMentions(
  files: Readonly<Record<string, string>>,
  known: readonly string[] = BUILTIN_TOOL_NAMES,
): UnknownToolMention[] {
  const names = new Set(known);
  const out: UnknownToolMention[] = [];
  for (const [file, text] of Object.entries(files)) {
    text.split('\n').forEach((lineText, i) => {
      const found = new Set<string>();
      for (const m of lineText.matchAll(/`([^`\n]+)`/g)) {
        const w = (m[1] ?? '').trim().replace(/\(.*$/, '');
        if (TOOL_SHAPE.test(w)) found.add(w);
      }
      for (const m of lineText.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\(/g))
        found.add(m[1] ?? '');
      for (const name of found) if (!names.has(name)) out.push({ file, name, line: i + 1 });
    });
  }
  return out;
}
