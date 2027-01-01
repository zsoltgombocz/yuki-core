import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createFakeClock,
  createIdGenerator,
  createLogger,
  createNullLogger,
  unwrap,
} from '@yuki/kernel';
import { createEventBus, createEventFactory, type YukiEvent } from '@yuki/events';
import { createBudgetGuard, createFakeLlm, createLlmClient } from '@yuki/llm';
import {
  createLlmCallRepository,
  createContentDeskRecords,
  createContentRepository,
  createMindRepository,
  createMindStore,
  createMemoryRepository,
  createPromiseStateRepository,
  createMessageRepository,
  createPersonRepository,
  createProposalRepository,
  createReminderRepository,
  createRunRepository,
  createSessionRepository,
  createSqliteEventStore,
  createTraceStore,
  createTaint,
  createToolCallRepository,
  migrate,
  openDatabase,
  privateTo,
  type Audience,
} from '@yuki/memory';
import { err, ok } from '@yuki/kernel';
import {
  createAgent,
  createBuiltinTools,
  createReminderService,
  createToolRegistry,
  type AgentDeps,
  type AgentNotice,
  type PromiseChecker,
  type ReminderNotice,
  type RunKind,
  type ToolContext,
  type BrowserRenderer,
  type ScreenshotStore,
  type ShellClient,
  type UserToolCatalog,
  type WebFetcher,
  type WebSearchProvider,
  type HabitPort,
  type BuiltinDeps,
} from '../src/index.js';

export const TZ = 'Europe/Budapest';
export const MORGAN = { id: 'discord:1000000000000000001', name: 'Morgan' };
export const TAYLOR = { id: 'discord:222222222222222222', name: 'Taylor' };
export const PISTA = { id: 'discord:333333333333333333', name: 'Pista' };

export const LLM = {
  provider: 'fake' as const,
  api_key_env: 'X',
  base_url: 'https://x',
  request_timeout_ms: 60_000,
  roles: {
    chat: {
      model: 'fake/chat',
      fallback: ['fake/chat-fallback'],
      temperature: 0.95,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    background: {
      model: 'fake/bg',
      fallback: [],
      temperature: 0.7,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    utility: {
      model: 'fake/util',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    vision: {
      model: 'fake/vision',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
  },
  capabilities: {},
  reasoning: {
    chat: 'none' as const,
    background: 'low' as const,
    utility: 'none' as const,
    vision: 'none' as const,
  },
  prices: {},
  budget: {
    daily_usd: 100,
    soft_ratio: 0.8,
    on_exceeded: 'downgrade' as const,
    inner_life_share: 0.3,
  },
};

export function setup(
  opts: {
    db?: ReturnType<typeof openDatabase>;
    start?: string;
    checker?: PromiseChecker;
    mood?: AgentDeps['mood'];
    habits?: HabitPort;
    search?: WebSearchProvider;
    fetcher?: WebFetcher;
    render?: 'auto' | 'always' | 'never';
    renderer?: BrowserRenderer;
    screenshots?: ScreenshotStore;
    shell?: ShellClient;
    userTools?: UserToolCatalog;
    /** The persona directory for `my_appearance`. */
    personaDir?: string;
    /** The private-run search query check. */
    queryCheck?: (query: string) => Promise<boolean>;
    /** Handles her X account follows (lowercase), for follow candidates. */
    followed?: readonly string[];
    /** Capture log lines (parsed JSON) instead of discarding them. */
    captureLogs?: boolean;
    /** Her recent curiosities, for the repeat check of `remember` kind curiosity. */
    recentCuriosities?: BuiltinDeps['recentCuriosities'];
  } = {},
) {
  const clock = createFakeClock(opts.start ?? '2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = opts.db ?? openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const logLines: Record<string, unknown>[] = [];
  const logger = opts.captureLogs
    ? createLogger({
        level: 'debug',
        destination: {
          write: (line: string) => {
            logLines.push(JSON.parse(line) as Record<string, unknown>);
          },
        },
      })
    : createNullLogger();
  const memories = createMemoryRepository(db, { clock, ids });
  const content = createContentRepository(db, { clock, ids });
  const promiseStates = createPromiseStateRepository(db, { clock });
  const persons = createPersonRepository(db, { clock });
  persons.ensure(MORGAN.id, MORGAN.name);
  persons.ensure(TAYLOR.id, TAYLOR.name);
  unwrap(persons.updateSettings(TAYLOR.id, { outreach: 'enabled' }));
  persons.ensure(PISTA.id, PISTA.name); // no setting: outreach disabled
  const reminders = createReminderRepository(db, { clock, ids });
  const messages = createMessageRepository(db, { clock, ids });
  const sessions = createSessionRepository(db, { clock, ids, timezone: TZ });
  const runs = createRunRepository(db, { clock, ids });
  const toolCalls = createToolCallRepository(db, { clock, ids });
  const calls = createLlmCallRepository(db, { clock, ids });
  const bus = createEventBus({ store: createSqliteEventStore(db), logger });
  const published: YukiEvent[] = [];
  bus.subscribe('probe', (e) => {
    published.push(e);
    return { status: 'deferred' };
  });
  const events = createEventFactory({ clock, ids, timezone: TZ });
  const notices: (AgentNotice | ReminderNotice)[] = [];
  const fake = createFakeLlm();
  const llm = createLlmClient({
    backend: fake,
    config: LLM,
    budget: createBudgetGuard({
      config: { timezone: TZ, llm: LLM },
      calls,
      clock,
      notify: () => undefined,
    }),
    calls,
    clock,
    logger,
    notify: () => undefined,
  });
  const reminderService = createReminderService({
    reminders,
    publisher: bus,
    events,
    clock,
    logger,
    notify: (n) => notices.push(n),
  });
  const notesDir = join(mkdtempSync(join(tmpdir(), 'yuki-ws-')), 'notes');
  const mind = createMindStore(db, { clock, ids });
  const committed: { id: string; personId: string }[] = [];
  const tools = createBuiltinTools({
    ...(opts.recentCuriosities ? { recentCuriosities: opts.recentCuriosities } : {}),
    commitments: mind,
    onCommitted: (c) => committed.push({ id: c.id, personId: c.personId }),
    config: {
      timezone: TZ,
      owner: { person_id: MORGAN.id, display_name: 'Morgan' },
      tools: {
        web_search: { provider: 'none', api_key_env: 'X', max_results: 5 },
        web_fetch: {
          max_bytes: 100_000,
          timeout_ms: 15_000,
          max_tokens_returned: 100,
          max_pdf_bytes: 1_000_000,
          max_pdf_pages: 60,
          render: opts.render ?? 'never',
          min_text_chars: 500,
        },
      },
    },
    memories,
    persons,
    reminders,
    promiseStates,
    proposals: createProposalRepository(db, { clock, ids }),
    publisher: bus,
    events,
    search: opts.search ?? { search: () => Promise.resolve(ok([])) },
    fetcher: opts.fetcher ?? {
      fetch: () => Promise.resolve(err({ code: 'network', message: 'offline' })),
    },
    ...(opts.renderer ? { renderer: opts.renderer } : {}),
    ...(opts.screenshots ? { screenshots: opts.screenshots } : {}),
    ...(opts.shell ? { shell: opts.shell } : {}),
    ...(opts.habits ? { habits: opts.habits } : {}),
    content: {
      repo: content,
      mind: createMindRepository(db, { clock, ids }),
      ideasPerDay: 3,
      dayStart: () => '2026-12-10T23:00:00.000Z',
      hasImage: (id: string) => createContentDeskRecords(db, { clock }).imageOf(id) !== null,
      ...(opts.followed ? { followedHandles: () => new Set(opts.followed) } : {}),
    },
    ...(opts.userTools ? { userTools: opts.userTools } : {}),
    conversations: {
      messages,
      sessions,
      nameOf: (id) => (id === null ? 'someone' : (persons.get(id)?.displayName ?? 'someone')),
    },
    notesDir,
    ...(opts.personaDir !== undefined ? { personaDir: opts.personaDir } : {}),
    ...(opts.queryCheck
      ? { queryCheck: (q: string) => (opts.queryCheck ?? (() => Promise.resolve(true)))(q) }
      : {}),
    onReminderCreated: () => {
      reminderService.refresh();
    },
    notify: (n) => notices.push(n),
    logger,
  });
  const registry = createToolRegistry({ tools, toolCalls });
  const traces = createTraceStore({
    dir: join(notesDir, '..', 'traces'),
    retentionDays: 14,
    clock,
    logger,
  });
  const agent = createAgent({
    llm,
    registry,
    traces,
    runs,
    clock,
    logger,
    notify: (n) => notices.push(n),
    ...(opts.checker ? { promiseChecker: opts.checker } : {}),
    ...(opts.mood ? { mood: opts.mood } : {}),
  });

  const ctx = (
    audience: Audience,
    extra: Partial<ToolContext> & { runKind?: RunKind } = {},
  ): ToolContext => ({
    runId: 'run-test',
    runKind: 'chat',
    audience,
    taint: createTaint(audience),
    lane:
      audience.kind === 'private'
        ? `discord:dm:${audience.audience[0]?.split(':')[1] ?? ''}`
        : 'discord:ch:1',
    clock,
    signal: new AbortController().signal,
    ...extra,
  });
  const dmCtx = (who = MORGAN, extra: Partial<ToolContext> = {}) =>
    ctx(privateTo(who.id), { turnAuthor: who, subject: who, ...extra });

  const call = async (name: string, args: unknown, c: ToolContext) =>
    registry.call(name, JSON.stringify(args), c);

  const toolRows = () =>
    db
      .prepare<[], { tool: string; ok: number; args_json_redacted: string }>(
        'SELECT tool, ok, args_json_redacted FROM tool_calls',
      )
      .all();
  const runRows = () =>
    db
      .prepare<[], { outcome: string; error: string | null }>('SELECT outcome, error FROM runs')
      .all();

  return {
    clock,
    ids,
    db,
    mind,
    committed,
    promiseStates,
    bus,
    published,
    fake,
    llm,
    memories,
    content,
    messages,
    sessions,
    persons,
    reminders,
    reminderService,
    registry,
    agent,
    notices,
    notesDir,
    ctx,
    dmCtx,
    call,
    toolRows,
    runRows,
    logLines,
    traces,
    events,
  };
}
