import { z } from 'zod';
import {
  costSummarySchema,
  costsQuerySchema,
  exportDocumentSchema,
  backupStatusSchema,
  configViewSchema,
  mindIdeasSchema,
  contentListSchema,
  contentDetailSchema,
  contentQuerySchema,
  productionDetailSchema,
  productionListSchema,
  mindTimelineQuerySchema,
  mindTimelineSchema,
  mergeListSchema,
  mergesQuerySchema,
  openPromiseListSchema,
  mindGraphSchema,
  mindGraphQuerySchema,
  mindEventPageSchema,
  mindEventsQuerySchema,
  mindEventSchema,
  mindStreamQuerySchema,
  mindNodeDetailSchema,
  mindExportDocumentSchema,
  mindExportQuerySchema,
  analysisSchema,
  analysisQuerySchema,
  thoughtPageSchema,
  thoughtsQuerySchema,
  livePersonaSchema,
  exportQuerySchema,
  runExportDocumentSchema,
  runExportQuerySchema,
  emptyQuerySchema,
  jobPageSchema,
  jobsQuerySchema,
  logPageSchema,
  logStreamQuerySchema,
  logsQuerySchema,
  messageRunSchema,
  activityLogPageSchema,
  activityLogQuerySchema,
  reminderPageSchema,
  remindersQuerySchema,
  runDetailSchema,
  statusSchema,
  traceSchema,
  turnPageSchema,
  turnsQuerySchema,
  logEventSchema,
  memoriesQuerySchema,
  memoryDetailSchema,
  memoryPageSchema,
  personListSchema,
  personDetailSchema,
  searchQuerySchema,
  searchResultSchema,
  turnStatsQuerySchema,
  turnStatsSchema,
  activityLogStatsQuerySchema,
  activityLogStatsSchema,
  stageProfileSchema,
  talkAcceptedSchema,
  talkHistorySchema,
  talkMessageParamsSchema,
  talkDiscordLoginParamsSchema,
  talkLoggedInSchema,
  talkSessionSchema,
  talkSessionsSchema,
  talkMyDataSchema,
  talkDeleteMeParamsSchema,
  talkDeletedSchema,
  talkStreamEventSchema,
  talkVoiceSchema,
  talkSpeechParamsSchema,
  talkTranscribeParamsSchema,
  talkTranscriptSchema,
} from './contracts.js';
import {
  analysisBundleQuerySchema,
  analysisBundleSchema,
  attentionSchema,
  audienceOnlyQuerySchema,
  conversationsQuerySchema,
  conversationsSchema,
  frontsSchema,
  healthActivityQuerySchema,
  healthActivitySchema,
  liveEventSchema,
  liveStreamQuerySchema,
  mindCapabilitiesSchema,
  mindNodeListSchema,
  mindNodesQuerySchema,
  mindStateQuerySchema,
  mindStateSchema,
  mindStepPageSchema,
  mindStepsQuerySchema,
  mindStimuliSchema,
  mindMapSchema,
  personNowSchema,
} from './mind2-contracts.js';

/** A run id path parameter. */
export const runIdParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** A PersonId path parameter (`discord:…`). */
export const personIdParam = z.string().regex(/^[A-Za-z0-9_:.-]{1,100}$/);
/** A Discord message id (snowflake) or an internal message id. */
export const messageIdParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * One endpoint. The server and the OpenAPI document both come from this table. Every route
 * reads, except the talk page's (`method: 'POST'`): a Discord login and a
 * message published like any front's. The `/api/v1/talk/` routes are served only by the talk
 * listener (`talk.listen`), with the talk app's token; the main API never serves them.
 */
export type RouteDef = {
  id: string;
  path: string;
  /** GET unless set. */
  method?: 'POST';
  /** The JSON body of a POST route. */
  body?: z.ZodType;
  summary: string;
  description?: string;
  params?: Record<string, z.ZodType>;
  query: z.ZodType;
  /**
   * JSON response, `sse` for the live tail, `download` for a gzip JSON file, `audio` bytes, or
   * `image` bytes of one of the listed types.
   */
  response:
    | z.ZodType
    | { sse: z.ZodType }
    | { download: z.ZodType }
    | { audio: string }
    | { image: readonly string[] };
  notFound?: boolean;
  /** Still served, but replaced by another route: clients should move off it. */
  deprecated?: boolean;
};

export const ROUTES = [
  {
    id: 'listTurns',
    path: '/api/v1/turns',
    summary: 'Turns (chat and proactive runs), newest first',
    description:
      'Filter `kind` to list other runs (heartbeat, nightly, …). `q` searches the question, the reply and the error.',
    query: turnsQuerySchema,
    response: turnPageSchema,
  },
  {
    id: 'getTurnStats',
    path: '/api/v1/turns/stats',
    summary: 'How many turns match the filters of /turns, by kind and outcome, and their cost',
    query: turnStatsQuerySchema,
    response: turnStatsSchema,
  },
  {
    id: 'getRun',
    path: '/api/v1/runs/{id}',
    summary: 'One run with its model calls, tool calls and messages',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: runDetailSchema,
    notFound: true,
  },
  {
    id: 'getRunTrace',
    path: '/api/v1/runs/{id}/trace',
    summary: 'The run trace, layer by layer',
    description:
      'Private content included: the owner token sees everything, like `yukictl trace`. 404 when traces are off or the trace has expired.',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: traceSchema,
    notFound: true,
  },
  {
    id: 'getRunExport',
    path: '/api/v1/runs/{id}/export',
    summary: 'Export one run as a gzip JSON download',
    description:
      'The run as `GET /runs/{id}` gives it, its activity log lines, and on request its trace (`trace=true`) and the conversation of its lane around it (`conversation=true`). Private content included (owner token). 413 when the document would exceed `export_max_bytes`.',
    params: { id: runIdParam },
    query: runExportQuerySchema,
    response: { download: runExportDocumentSchema },
    notFound: true,
  },
  {
    id: 'getMessageRun',
    path: '/api/v1/messages/{id}/run',
    summary: 'The run behind a message',
    description:
      "`id` is a Discord message id (or an internal message id). Yuki's message → the run that wrote it; a user message → the run that answered it.",
    params: { id: messageIdParam },
    query: emptyQuerySchema,
    response: messageRunSchema,
    notFound: true,
  },
  {
    id: 'listLogs',
    path: '/api/v1/logs',
    summary: 'Structured log events, newest first',
    description: 'Use `run_id` for the log lines of one run.',
    query: logsQuerySchema,
    response: logPageSchema,
  },
  {
    id: 'streamLogs',
    path: '/api/v1/logs/stream',
    summary: 'Live log tail (Server-Sent Events)',
    description:
      'Each event: `id: <log id>`, `event: log`, `data: <LogEvent JSON>`. A `: ping` comment every 15 s. Resume with `after_id` or the `Last-Event-ID` header. The bearer token goes in the Authorization header, so use a fetch-based SSE client (EventSource cannot send headers); never put the token in the URL.',
    query: logStreamQuerySchema,
    response: { sse: logEventSchema },
  },
  {
    id: 'listNaplo',
    path: '/api/v1/activity-log',
    summary: 'Activity log lines, newest first',
    query: activityLogQuerySchema,
    response: activityLogPageSchema,
  },
  {
    id: 'getActivityLogStats',
    path: '/api/v1/activity-log/stats',
    summary: 'How many activity log lines match the filters of /activity-log, per category',
    query: activityLogStatsQuerySchema,
    response: activityLogStatsSchema,
  },
  {
    id: 'getCosts',
    path: '/api/v1/costs',
    summary: 'Model spend per local day, role and model',
    description: 'Default range: the last 30 days.',
    query: costsQuerySchema,
    response: costSummarySchema,
  },
  {
    id: 'listReminders',
    path: '/api/v1/reminders',
    summary: 'Reminders by due time',
    description: '`since`/`until` filter the due time.',
    query: remindersQuerySchema,
    response: reminderPageSchema,
  },
  {
    id: 'listJobs',
    path: '/api/v1/jobs',
    summary: 'Background jobs and their last run',
    description: '`since`/`until` filter the last run time.',
    query: jobsQuerySchema,
    response: jobPageSchema,
  },
  {
    id: 'getExport',
    path: '/api/v1/export',
    summary: 'Export a day or a date range as a gzip JSON download',
    description:
      'Local days, inclusive, at most `export_max_days`. Private content included (the owner token sees everything); traces only with `traces=true`. 413 when the document would exceed `export_max_bytes`. Not paged.',
    query: exportQuerySchema,
    response: { download: exportDocumentSchema },
  },
  {
    id: 'getPersona',
    path: '/api/v1/persona',
    summary: 'The live persona files with their hashes (for the web editor)',
    description:
      'Read by the daemon, so the web needs no access to the persona dir. Writes go through admin requests, never through this API. 503 when the persona dir cannot be read.',
    query: emptyQuerySchema,
    response: livePersonaSchema,
  },
  {
    id: 'listMerges',
    path: '/api/v1/merges',
    summary: 'Weekly near-duplicate merge proposals with both entries (for the web platform)',
    description:
      '`status` filters (default `open`, `all` for every one), newest first. Each side is the memory as it is now, or null when it is gone. Applying or rejecting goes through admin requests (`merge_apply`, `merge_reject`), never through this API.',
    query: mergesQuerySchema,
    response: mergeListSchema,
  },
  {
    id: 'getConfig',
    path: '/api/v1/config',
    summary: 'The live config file (for the web Settings page)',
    description:
      'The file with its hash, the parsed config, its JSON Schema and key descriptions, the keys the web may not change, and which environment variables are set (names only, never values). Edits go through admin requests (`config_apply`, `config_rollback`), never through this API. 503 when the daemon was not given its config file.',
    query: emptyQuerySchema,
    response: configViewSchema,
  },
  {
    id: 'getBackup',
    path: '/api/v1/backup',
    summary: 'The state of the backups (for the web platform)',
    description:
      'Last run, the local copy, the scheduled jobs and, per restic target, the last snapshot, repository check and restore test. Running a backup goes through an admin request (`backup_run`), never through this API.',
    query: emptyQuerySchema,
    response: backupStatusSchema,
  },
  {
    id: 'listPromises',
    path: '/api/v1/promises',
    summary: 'Open promises, oldest first (for the web platform)',
    description:
      'Every open promise with its person, whether it waits on someone, its due time and whether it is stale. Closing or dropping one goes through an admin request (`promise_close`, `promise_drop`).',
    query: emptyQuerySchema,
    response: openPromiseListSchema,
  },
  {
    id: 'getMindGraph',
    path: '/api/v1/mind/graph',
    summary: 'Her mind as a graph: nodes, links and person anchors',
    description:
      'Every compartment, each item with its label (owner only). With `to`, the graph as it was then, rebuilt from the event log.',
    query: mindGraphQuerySchema,
    response: mindGraphSchema,
  },
  {
    id: 'listMindEvents',
    path: '/api/v1/mind/events',
    summary: 'Changes of her mind, oldest first (replay, timeline)',
    query: mindEventsQuerySchema,
    response: mindEventPageSchema,
  },
  {
    id: 'streamMind',
    path: '/api/v1/mind/stream',
    summary: 'Live tail of her mind (SSE): new events and thoughts',
    query: mindStreamQuerySchema,
    response: { sse: mindEventSchema },
  },
  {
    id: 'getMindNode',
    path: '/api/v1/mind/nodes/{id}',
    summary: 'One node with its history, links, thoughts and runs (with cost)',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: mindNodeDetailSchema,
    notFound: true,
  },
  {
    id: 'listThoughts',
    path: '/api/v1/mind/thoughts',
    summary: 'Her stream of thoughts, newest first',
    query: thoughtsQuerySchema,
    response: thoughtPageSchema,
  },
  {
    id: 'listContent',
    path: '/api/v1/content',
    summary:
      'Her content items (posts, threads, replies, videos), newest change first, with counts',
    description:
      'Every idea and draft in one place. She drafts; the owner approves a version (`content_approve` admin request with its id and hash), posts it by hand and records the URL (`content_publish`). Nothing is published by her. Video items link to their production.',
    query: contentQuerySchema,
    response: contentListSchema,
  },
  {
    id: 'getContent',
    path: '/api/v1/content/{id}',
    summary: 'One content item: every version with its checks, the approvals and the history',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: contentDetailSchema,
    notFound: true,
  },
  {
    id: 'getContentImage',
    path: '/api/v1/content/{id}/image',
    summary: 'The picture the owner attached to a content item (since 2.38.0)',
    description:
      'The bytes as the owner uploaded them (`content_image` admin request), with their type (PNG, JPEG or WebP). 404 when the item has no picture.',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: { image: ['image/png', 'image/jpeg', 'image/webp'] },
    notFound: true,
  },
  {
    id: 'listProductions',
    path: '/api/v1/productions',
    summary: 'Short-video productions, newest first, with the format mix',
    description:
      'An accepted video idea becomes a production: research, a script package with marked facts and sources, a fact check and filters, then the owner review (`production_review` admin request). Nothing is published by her. Deprecated for listing: every production is also a video item of `GET /api/v1/content`.',
    query: emptyQuerySchema,
    response: productionListSchema,
    deprecated: true,
  },
  {
    id: 'getProduction',
    path: '/api/v1/productions/{id}',
    summary:
      'One production: every script revision with its fact check and filters, and every state change',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: productionDetailSchema,
    notFound: true,
  },
  {
    id: 'getMindTimeline',
    path: '/api/v1/mind/timeline',
    summary: 'Major changes of her mind with their why, newest first',
    description:
      'A new opinion or project, an opinion that changed a lot, a project finished or dropped, a video idea, and research outcomes.',
    query: mindTimelineQuerySchema,
    response: mindTimelineSchema,
  },
  {
    id: 'getMindIdeas',
    path: '/api/v1/mind/ideas',
    summary: 'Her video ideas (projects proposed to the owner), open ones first',
    description:
      'Deciding goes through the admin request `idea_decide` (accept, defer, decline); nothing is produced automatically. Deprecated: her ideas are content items of `GET /api/v1/content` (decided with `content_decide`).',
    query: emptyQuerySchema,
    response: mindIdeasSchema,
    deprecated: true,
  },
  {
    id: 'getMindExport',
    path: '/api/v1/mind/export',
    summary: 'Export what her mind did in a date range as a gzip JSON download',
    description:
      'Local days, inclusive, at most `export_max_days`: the graph at the start and at the end, every node created or touched with its history and score over time, new links, the raw event log, thoughts, the runs that worked on the mind with their cost, thought ticks and inner-life spend per day, and counts. Every item with its label (owner only). 413 when the document would exceed `export_max_bytes`. Not paged.',
    query: mindExportQuerySchema,
    response: { download: mindExportDocumentSchema },
  },
  {
    id: 'getAnalysis',
    path: '/api/v1/analysis',
    summary: 'Analyse her inner life over a date range (read only)',
    description:
      'Local days, inclusive, at most 31: per day thoughts (outward and inward), thought ticks, research and discovery runs, web slots, heartbeats by kind, inner-life spend against its cap and total spend; research topics; thoughts that repeat recent ones; curiosities and promises; and warnings computed by code with the numbers behind them. Every compartment, examples with their labels (owner only). Changes nothing.',
    query: analysisQuerySchema,
    response: analysisSchema,
  },
  {
    id: 'listMemories',
    path: '/api/v1/memories',
    summary: 'Memories: full-text search, or newest first',
    description:
      'Every compartment, each entry with its visibility label (owner only). Deleted entries are never listed. Reverting one goes through an admin request (`memory_revert`).',
    query: memoriesQuerySchema,
    response: memoryPageSchema,
  },
  {
    id: 'getMemory',
    path: '/api/v1/memories/{id}',
    summary: 'One memory with its revisions, newest first',
    description: 'Each revision is the state before one change. 404 when unknown or deleted.',
    params: { id: runIdParam },
    query: emptyQuerySchema,
    response: memoryDetailSchema,
    notFound: true,
  },
  {
    id: 'listPeople',
    path: '/api/v1/people',
    summary: 'Every person Yuki knows, the most recent DM first',
    description:
      'With effective outreach, last DM and last message, and counts of open threads, promises, curiosities, facts and mind nodes about them.',
    query: emptyQuerySchema,
    response: personListSchema,
  },
  {
    id: 'getPerson',
    path: '/api/v1/people/{id}',
    summary: 'One person: open threads, promises, curiosities, facts, mind nodes and recent turns',
    description: 'Every item with its visibility label (owner only). `id` is a PersonId.',
    params: { id: personIdParam },
    query: emptyQuerySchema,
    response: personDetailSchema,
    notFound: true,
  },
  {
    id: 'search',
    path: '/api/v1/search',
    summary: 'Search everything: people, memories, messages, promises, runs and mind nodes',
    description:
      'Grouped hits, each group best match first and capped by `limit`. Full-text search for memories and messages; names, run text and mind nodes by substring. Every hit with its label (owner only).',
    query: searchQuerySchema,
    response: searchResultSchema,
  },
  {
    id: 'loginTalkDiscord',
    path: '/api/v1/talk/login/discord',
    method: 'POST',
    summary: 'Log in on the talk page with Discord: a session for a person the config lets in',
    description:
      'Talk token only. The body carries the Discord OAuth access token the talk app got (scope `identify`, and `email` for a request to talk); the API asks Discord who it is and opens a session for a Discord id in `talk.discord_login` or one whose request the owner approved, as the person that account is (known from Discord, or new under its Discord name). Since 2.40.0 anyone else files a request to talk: with `adultConfirmed: true` the first login records it and answers 403 `pending` (so do later logins while it waits); without it, 403 `adult_required`. A request turned down or blocked gets 403 `not_allowed`. 200 with the session token (shown once); 502 `unavailable` when Discord does not answer; 429 after too many refused logins or new requests. The access token is neither stored nor logged.',
    query: emptyQuerySchema,
    body: talkDiscordLoginParamsSchema,
    response: talkLoggedInSchema,
  },
  {
    id: 'getTalkSession',
    path: '/api/v1/talk/session',
    summary: 'Who a talk session talks as (`x-talk-session`)',
    query: emptyQuerySchema,
    response: talkSessionSchema,
  },
  {
    id: 'postTalkMessage',
    path: '/api/v1/talk/messages',
    method: 'POST',
    summary: "A message on the talk page from the session's person",
    description:
      "Talk token and `x-talk-session`. Published like any front's message, in the person's own talk lane (private to them, like a DM from them); her reply comes on `GET /talk/stream`. 202 with the event id; 429 past the session's messages per minute. 503 when `talk.enabled` is false.",
    query: emptyQuerySchema,
    body: talkMessageParamsSchema,
    response: talkAcceptedSchema,
  },
  {
    id: 'streamTalk',
    path: '/api/v1/talk/stream',
    summary: "The session's talk page live: her replies, its messages and her avatar signals",
    description:
      "Talk token and `x-talk-session`. Server-sent events: `event: message`, `event: stage`, `event: delta` (a checked clause of a reply still being written) and `event: retract` (pieces of a reply held at the end, to remove), each `data:` one TalkStreamEvent. A new stream first gets the current stage state. Only the session person's lane, plus background behaviors that carry no content (sleep, reading, writing).",
    query: emptyQuerySchema,
    response: { sse: talkStreamEventSchema },
  },
  {
    id: 'getTalkHistory',
    path: '/api/v1/talk/history',
    summary: "The newest messages of the session person's talk page (talk.history_limit)",
    query: emptyQuerySchema,
    response: talkHistorySchema,
  },
  {
    id: 'getTalkVoice',
    path: '/api/v1/talk/voice',
    summary: 'Whether her replies can be spoken and recordings transcribed on the talk page',
    description: 'Talk token and `x-talk-session`.',
    query: emptyQuerySchema,
    response: talkVoiceSchema,
  },
  {
    id: 'postTalkSpeech',
    path: '/api/v1/talk/speech',
    method: 'POST',
    summary: "One piece of one of her replies on the session's page, spoken (audio/mpeg)",
    description:
      "Talk token and `x-talk-session`. Only her own replies on the session person's page, by the id the page got them under; the text is never taken from the request, so this speaks nothing else. Pieces are split at sentence ends (`speech.parts` on the message): ask for part 0 first and the next while one plays. Recorded with its cost; 402 `budget` when the day's budget is spent, 404 when the reply or part is not there, 503 when `voice.tts.enabled` is false.",
    query: emptyQuerySchema,
    body: talkSpeechParamsSchema,
    response: { audio: 'audio/mpeg' },
  },
  {
    id: 'postTalkTranscribe',
    path: '/api/v1/talk/transcribe',
    method: 'POST',
    summary: "The words of a recording from the session's person",
    description:
      "Talk token and `x-talk-session`. The audio is transcribed and not kept; the page sends the words as a message itself. At most `voice.stt.per_minute` recordings a minute per session (429), about `voice.stt.max_seconds` long (413 when larger). Recorded with its cost; 402 `budget` when the day's budget is spent, 503 when `voice.stt.enabled` is false.",
    query: emptyQuerySchema,
    body: talkTranscribeParamsSchema,
    response: talkTranscriptSchema,
  },
  {
    id: 'getStageProfile',
    path: '/api/v1/talk/stage-profile',
    summary: "Her avatar's body language: the defaults with the persona's stage.yaml over them",
    description: 'Talk token and `x-talk-session`.',
    query: emptyQuerySchema,
    response: stageProfileSchema,
  },
  {
    id: 'getTalkMyData',
    path: '/api/v1/talk/my-data',
    summary: "The session person's own data, to download (since 2.41.0)",
    description:
      "Talk token and `x-talk-session`. One JSON document: their request to talk (if any), their talk sessions (no tokens), their talk page conversation, and her memory entries and mind nodes private to them alone. Nothing shared with anyone else, nothing of the owner's and nothing of another person is ever in it. Bounded: the newest 2000 messages, 500 memory entries and 500 mind nodes, cut further (newest kept, `truncated: true`) to stay well under `max_response_bytes`.",
    query: emptyQuerySchema,
    response: talkMyDataSchema,
  },
  {
    id: 'postTalkDeleteMe',
    path: '/api/v1/talk/delete-me',
    method: 'POST',
    summary: "Delete the session person's data (since 2.41.0)",
    description:
      'Talk token and `x-talk-session`; the body must be `{ "confirm": "DELETE" }` (400 otherwise). Deletes their talk page conversation (messages, its summaries, the stored text and pictures of what they sent), forgets for good the memory entries and mind nodes private to them alone (like her forget tool), ends all their sessions and removes their request to talk, so a later login files a new request for the owner to decide. Anything shared with other people stays. An account on `talk.discord_login` (the owner and the people they listed) cannot do this here: 403 `listed_account`. Recorded in the activity log with ids and counts only.',
    query: emptyQuerySchema,
    body: talkDeleteMeParamsSchema,
    response: talkDeletedSchema,
  },
  {
    id: 'getTalkSessions',
    path: '/api/v1/talk-sessions',
    summary: "The talk page's sessions and who may log in (no tokens)",
    query: emptyQuerySchema,
    response: talkSessionsSchema,
  },
  {
    id: 'getMindState',
    path: '/api/v1/mind/state',
    summary: 'The last State block per lane and person, as the model saw it',
    description:
      'Read from the run traces of the last 7 days: the text, its tokens, the node ids with section and rank score, and what was left out. `available` is false when traces are off. `audience` narrows to what that audience may see.',
    query: mindStateQuerySchema,
    response: mindStateSchema,
  },
  {
    id: 'listMindSteps',
    path: '/api/v1/mind/steps',
    summary: 'Steps of her loop, newest first: stimulus, working set, actions, accepted or refused',
    description:
      'Each refused action carries the reason code; `rejected=true` lists only steps with one. Paged with `cursor`.',
    query: mindStepsQuerySchema,
    response: mindStepPageSchema,
  },
  {
    id: 'getMindStimuli',
    path: '/api/v1/mind/stimuli',
    summary: 'The stimulus queue, what runs now and her next wake',
    description: '`available` is false when the loop does not run in this process (empty lists).',
    query: audienceOnlyQuerySchema,
    response: mindStimuliSchema,
  },
  {
    id: 'getMindMap',
    path: '/api/v1/mind/map',
    summary: "Her mind as the owner's Mind page draws it: topic islands, about you, loose findings",
    description:
      'Since 2.45.0. Topics of 3 nodes or more as islands (at most 14, busiest first); findings no question links to join the nearest topic by similarity, or stay loose; what she knows about the owner apart; a question asked again and again as one node; what she found today and yesterday; what is stuck. People, episodes, situations and her built-in habits are not on it. Labels are at most 32 characters and never the body.',
    query: audienceOnlyQuerySchema,
    response: mindMapSchema,
  },
  {
    id: 'getMindCapabilities',
    path: '/api/v1/mind/capabilities',
    summary: 'What she can do (capability nodes with ok/fail counts) and her gaps',
    description:
      'Granting or declining goes through the admin request `capability_decide`, never through this API.',
    query: audienceOnlyQuerySchema,
    response: mindCapabilitiesSchema,
  },
  {
    id: 'listMindNodes',
    path: '/api/v1/mind/nodes',
    summary: 'Nodes of her mind by type, phase, status and person, the latest change first',
    description:
      'Without bodies; open one with `/mind/nodes/{id}`. Moving one goes through the admin request `mind_transition`.',
    query: mindNodesQuerySchema,
    response: mindNodeListSchema,
  },
  {
    id: 'getPersonNow',
    path: '/api/v1/people/{id}/now',
    summary:
      'What is live between her and one person: commitments, deliverables, situations, asks, facts',
    params: { id: personIdParam },
    query: audienceOnlyQuerySchema,
    response: personNowSchema,
    notFound: true,
  },
  {
    id: 'getFronts',
    path: '/api/v1/fronts',
    summary: 'Her senses (input adapters): connected, last event, backlog',
    description:
      '`live` is false when the adapters do not report here; the list then comes from the stored events of the last 7 days.',
    query: emptyQuerySchema,
    response: frontsSchema,
  },
  {
    id: 'listConversations',
    path: '/api/v1/conversations',
    summary: 'Conversations of the last day (lanes with messages), the most recent first',
    description: 'Active: a message in the last 15 minutes.',
    query: conversationsQuerySchema,
    response: conversationsSchema,
  },
  {
    id: 'getAttention',
    path: '/api/v1/attention',
    summary: 'What needs the owner, computed on the server, the most urgent first',
    description:
      'Her asks to the owner, capability requests and gaps, content in review, stale commitments, merge proposals, persona change proposals, budget and backup alerts, an available update, and the warnings of the analysis of today.',
    query: audienceOnlyQuerySchema,
    response: attentionSchema,
  },
  {
    id: 'getHealthActivity',
    path: '/api/v1/health/activity',
    summary: 'Steps and model calls per hour, job history and the last doctor check',
    query: healthActivityQuerySchema,
    response: healthActivitySchema,
  },
  {
    id: 'streamLive',
    path: '/api/v1/live/stream',
    summary: 'The merged live timeline (SSE): mind changes, steps, activity log lines and messages',
    description:
      'Each event: `id: <mind>-<step>-<activity>-<message>` (resume with `resume` or `Last-Event-ID`), `event: live`, `data: <LiveEvent JSON>`. Titles are code-written (no message text). A `: ping` comment every 15 s.',
    query: liveStreamQuerySchema,
    response: { sse: liveEventSchema },
  },
  {
    id: 'getAnalysisBundle',
    path: '/api/v1/export/analysis',
    summary: 'The AI-analysis bundle of a date range as a gzip JSON download',
    description:
      'One document with a README for an AI reader: settings, the mind at the start and the end, every step, the State blocks as sent, conversations, commitment lifecycles, capability outcomes, asks, costs and KPIs. Owner only; `anonymize=true` replaces person ids, names and Discord ids with stable placeholders. 413 when it would exceed `export_max_bytes`.',
    query: analysisBundleQuerySchema,
    response: { download: analysisBundleSchema },
  },
  {
    id: 'getStatus',
    path: '/api/v1/status',
    summary: 'Live daemon status',
    query: emptyQuerySchema,
    response: statusSchema,
  },
] as const satisfies readonly RouteDef[];

export type RouteId = (typeof ROUTES)[number]['id'];
