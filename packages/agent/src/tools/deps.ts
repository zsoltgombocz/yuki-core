import type { Config, Logger, PersonId } from '@yuki/kernel';
import type { EventFactory, EventPublisher, Visibility } from '@yuki/events';
import type {
  Audience,
  MemoryRepository,
  Taint,
  PersonRepository,
  ProposalRepository,
  ReminderRepository,
  SharePoolRepository,
  PromiseStateRepository,
  ContentRepository,
  MindRepository,
  MindStore,
} from '@yuki/memory';
import type { WebFetcher } from '../web/fetch.js';
import type { WebSearchProvider } from '../web/search.js';
import type { QueryCheck } from '../query-check.js';
import type { BrowserRenderer } from '../web/render.js';
import type { ShellClient } from '../shell/client.js';
import type { UserToolCatalog } from '../user-tool-catalog.js';
import type { ToolContext } from '../tool.js';
import type { ConversationDeps } from './conversation-tools.js';
import { err, ok, type Result } from '@yuki/kernel';
import { toolError, type ToolFailure } from '../tool.js';

/** Notices from tools for the activity log. */
export type AgentNotice =
  | { type: 'proposal'; id: string; target: string; runId: string }
  | {
      type: 'reminder_created';
      id: string;
      dueAt: string;
      origin: 'self' | 'requested';
      runId: string;
    }
  | { type: 'reminder_cancelled'; id: string; runId: string }
  | { type: 'promise_unrecorded'; runId: string; what: string }
  | { type: 'notes_write'; path: string; runId: string }
  /** A reply promising a reminder was sent although nothing was scheduled. */
  | { type: 'promise_without_schedule'; runId: string; lane: string }
  /** A shell command changed workspace files outside notes/ (count only). */
  | { type: 'shell_modified'; runId: string; count: number }
  /** Ids and kinds only: the content is gone. */
  | { type: 'forgotten'; runId: string; requester: string; ids: string[]; kinds: string[] };

/**
 * Keeps a `web_fetch` screenshot: stored as an attachment with
 * the run's taint, described by the vision role. The caption only reaches
 * the run that took it.
 */
export interface ScreenshotStore {
  store(png: Buffer, ctx: ToolContext): Promise<{ caption?: string }>;
}

/** Dependencies of the built-in tools. */
export type BuiltinDeps = {
  config: Pick<Config, 'timezone' | 'owner'> & {
    tools: Pick<Config['tools'], 'web_search' | 'web_fetch'> & {
      browser?: Pick<Config['tools']['browser'], 'page_timeout_ms'>;
      shell?: Pick<Config['tools']['shell'], 'timeout_ms'>;
    };
  };
  memories: MemoryRepository;
  persons: Pick<PersonRepository, 'get' | 'list'>;
  reminders: ReminderRepository;
  proposals: ProposalRepository;
  publisher: EventPublisher;
  events: EventFactory;
  search: WebSearchProvider;
  /** Checks `web_search` queries of private background runs; absent: no check. */
  queryCheck?: QueryCheck;
  fetcher: WebFetcher;
  /** The browser tier of `web_fetch`; absent: tier 1 only, `render_unavailable` when wanted. */
  renderer?: BrowserRenderer;
  /** Stores a `web_fetch` screenshot with the run's taint and describes it (perception). */
  screenshots?: ScreenshotStore;
  /** The shell runner; absent: no `shell`, `run_user_tool`, `tools_reload`. */
  shell?: ShellClient;
  /** User tools from the workspace. */
  userTools?: UserToolCatalog;
  /** Enables `conversation_lookup`. */
  conversations?: ConversationDeps;
  /** How far each promise can go on its own (`promise_update`, `promise_add`); absent: only dropping works. */
  promiseStates?: Pick<PromiseStateRepository, 'update'>;
  /**
   * Her commitments in the mind: `commitment_fulfil`, `commitment_update` and
   * `promise_done` with a result; absent: they answer that it is not available.
   */
  commitments?: Pick<MindStore, 'get' | 'byLegacyRef' | 'fulfil' | 'transition' | 'markDelivered'>;
  /**
   * A promise was recorded in a conversation (`promise_add`, new, not a repeat):
   * her loop is told, so the work starts soon and not only at its due time.
   */
  onCommitted?: (c: { id: string; personId: PersonId; visibility: Visibility }) => void;
  /**
   * Her curiosities as this run's compartment may see them (any status, newest first): a new
   * one (`remember` kind curiosity) that keeps rewording a recent question is refused. Absent:
   * no check.
   */
  recentCuriosities?: (audience: Audience) => { text: string; createdAt: string }[];
  /** Enables `share_later`: the per-person share pool and its expiry in days. */
  sharePool?: Pick<SharePoolRepository, 'add'> & { days: number };
  /** `{workspace_dir}/notes`. */
  notesDir: string;
  /** The persona directory, for `my_appearance`; absent: it answers that there are no notes. */
  personaDir?: string;
  /** Called after a reminder is stored so the scheduler can re-arm. */
  onReminderCreated: () => void;
  /** Her content hub, for the content tools; absent: they answer that it is not available. */
  content?: ContentPort;
  /** Her habits, for the `habit` tool; absent: it answers that habits are not available. */
  habits?: HabitPort;
  notify: (n: AgentNotice) => void;
  logger: Logger;
};

/**
 * The content hub as her tools see it: list, propose and draft. There is no
 * way to approve, withdraw or publish here: that is the owner's desk alone.
 */
export type ContentPort = {
  repo: Pick<
    ContentRepository,
    'list' | 'get' | 'currentVersion' | 'create' | 'addVersion' | 'isNew' | 'ownIdeasSince'
  >;
  mind: Pick<MindRepository, 'get'>;
  /** New ideas of her own a day (`content.ideas_per_day`). */
  ideasPerDay: number;
  /** Start of the local day (ISO), for the daily cap. */
  dayStart: () => string;
  /** Whether the owner attached a picture to the item (a fact only; absent: never said). */
  hasImage?: (id: string) => boolean;
  /**
   * Handles her X account already follows (lowercase, no @), from the last stored read of
   * `x_following` (no request); absent or empty: not known.
   */
  followedHandles?: () => ReadonlySet<string>;
};

/** A habit as her tool asks for it. */
export type HabitSpec = {
  title: string;
  task: string;
  every_hours?: number;
  window?: [number, number];
  tools?: string[];
  why: string;
};

/** What a habit change answers: ok, or a refusal code. */
export type HabitAnswer = { ok: true; id?: string } | { ok: false; code: string };

/** A habit she keeps, as the `habit` tool sees it (habits are public routines). */
export type HabitSummary = {
  id: string;
  title: string;
  task: string;
  /** Her rhythm in words ("every 24 h"). */
  rhythm: string;
  status: 'active' | 'paused';
  builtin: boolean;
};

/** The habit store as the `habit` tool sees it (the mind loop's habits). */
export type HabitPort = {
  /** The habits she keeps (active or paused), so a new one that repeats one is not made. */
  kept?: () => readonly HabitSummary[];
  create(input: HabitSpec, taint: Taint, runId?: string): HabitAnswer;
  change(
    id: string,
    patch: Partial<HabitSpec>,
    audience: Audience,
    taint: Taint,
    runId?: string,
  ): HabitAnswer;
  setStatus(
    id: string,
    status: 'active' | 'paused' | 'dropped',
    why: string,
    audience: Audience,
    taint: Taint,
    runId?: string,
  ): HabitAnswer;
};

/** Resolve a person argument (id or display name) or default to the run's subject/author. */
export function resolvePerson(
  deps: Pick<BuiltinDeps, 'persons'>,
  ctx: ToolContext,
  arg: string | undefined,
): Result<{ id: PersonId; name: string }, ToolFailure> {
  if (arg === undefined || arg.trim() === '') {
    const who = ctx.subject ?? ctx.turnAuthor;
    if (who) return ok({ id: who.id, name: who.name });
    return err(toolError('person_required', 'say which person this is about'));
  }
  const byId = deps.persons.get(arg);
  if (byId) return ok({ id: byId.id, name: byId.displayName });
  const lower = arg.trim().toLowerCase();
  const matches = deps.persons.list().filter((p) => p.displayName.toLowerCase() === lower);
  const first = matches[0];
  if (matches.length === 1 && first) return ok({ id: first.id, name: first.displayName });
  if (matches.length > 1)
    return err(toolError('person_ambiguous', `several people are called ${arg}`));
  return err(toolError('person_unknown', `I do not know anyone called ${arg}`));
}
