import type { Mode } from '@yuki/kernel';
import { MODES } from '@yuki/kernel';

/** A parsed owner command. */
export type OwnerCommand =
  | { name: 'mode'; mode: Mode }
  | { name: 'status' }
  | { name: 'pause'; what: 'slow' }
  | { name: 'resume'; what: 'slow' }
  | { name: 'budget' }
  | { name: 'forget'; memoryId: string };

/** Why a command could not be parsed. */
export type CommandParseError = { error: string };

/** Help text listing the commands. */
export const COMMAND_HELP =
  'Commands: !mode private|stream|quiet · !status · !pause slow · !resume slow · !budget · !forget <memory_id>';

/** Whether a DM text is a command (starts with `!`). */
export const isCommandText = (text: string): boolean => text.trimStart().startsWith('!');

/** Parse `name` + `args` (from `!name args…` or an `owner_command` event). */
export function parseOwnerCommand(
  name: string,
  args: readonly string[],
): OwnerCommand | CommandParseError {
  const a0 = args[0];
  switch (name) {
    case 'mode':
      return a0 !== undefined && (MODES as readonly string[]).includes(a0)
        ? { name: 'mode', mode: a0 as Mode }
        : { error: `usage: !mode ${MODES.join('|')}` };
    case 'status':
      return { name: 'status' };
    case 'budget':
      return { name: 'budget' };
    case 'pause':
    case 'resume':
      return a0 === 'slow' ? { name, what: 'slow' } : { error: `usage: !${name} slow` };
    case 'forget':
      return a0 !== undefined && a0 !== ''
        ? { name: 'forget', memoryId: a0 }
        : { error: 'usage: !forget <memory_id>' };
    default:
      return { error: `unknown command !${name}. ${COMMAND_HELP}` };
  }
}

/** Parse a `!…` DM text. */
export function parseCommandText(text: string): OwnerCommand | CommandParseError {
  const [head = '', ...rest] = text.trim().slice(1).split(/\s+/);
  return parseOwnerCommand(head.toLowerCase(), rest);
}
