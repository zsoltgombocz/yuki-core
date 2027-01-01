import type { AnyTool } from '../tool.js';
import type { BuiltinDeps } from './deps.js';
import { conversationTools } from './conversation-tools.js';
import { memoryTools } from './memory-tools.js';
import { commitmentTools } from './commitment-tools.js';
import { miscTools } from './misc-tools.js';
import { scheduleTools } from './schedule-tools.js';
import { webTools } from './web-tools.js';
import { shellTools } from './shell-tools.js';
import { habitTools } from './habit-tools.js';
import { contentTools } from './content-tools.js';

export * from './deps.js';
export { CONVERSATION_LOOKUP_LIMIT, type ConversationDeps } from './conversation-tools.js';
export { NOTES_LIST_MAX, confineNotePath, listNotes, notesSubdir } from './misc-tools.js';
export { MAX_PENDING_REMINDERS } from './schedule-tools.js';
export { contentAllowed } from './content-tools.js';
export { HABIT_REPEAT_OVERLAP, keptHabitLike, windowOf } from './habit-tools.js';

/**
 * The names of every built-in tool, whether or not a deployment
 * enables it. Persona text may name only these (`unknownToolMentions`); a test
 * keeps the list equal to what {@link createBuiltinTools} registers.
 */
export const BUILTIN_TOOL_NAMES = [
  'web_search',
  'web_fetch',
  'memory_search',
  'remember',
  'memory_update',
  'person_page_update',
  'habit',
  'content_list',
  'content_view',
  'content_propose',
  'content_draft',
  'forget',
  'promise_add',
  'promise_update',
  'promise_done',
  'commitment_fulfil',
  'commitment_update',
  'today_log',
  'journal_write',
  'conversation_lookup',
  'schedule_once',
  'schedule_list',
  'schedule_cancel',
  'notes_list',
  'notes_read',
  'notes_write',
  'send_message',
  'share_later',
  'propose_change',
  'time_now',
  'my_appearance',
  'shell',
  'run_user_tool',
  'tools_reload',
] as const;

/** Every built-in tool (`shell`, `run_user_tool`, `tools_reload` only with a shell runner). */
export function createBuiltinTools(deps: BuiltinDeps): AnyTool[] {
  return [
    ...webTools(deps),
    ...memoryTools(deps),
    ...commitmentTools(deps),
    ...conversationTools(deps),
    ...scheduleTools(deps),
    ...miscTools(deps),
    ...habitTools(deps),
    ...contentTools(deps),
    ...shellTools(deps),
  ];
}
