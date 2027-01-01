import type { ActivityLogCategory, ActivityLogEntry } from '@yuki/memory';

/** A daemon notice: a type and loose fields. */
export type NoticeLike = { type: string } & Record<string, unknown>;

const CATEGORY: Record<string, ActivityLogCategory> = {
  reply_sent: 'result',
  reminder_fired: 'result',
  reminder_created: 'result',
  reminder_cancelled: 'result',
  proactive_decision: 'decision',
  initiative_marked: 'heartbeat',
  mode_changed: 'decision',
  lane_closed: 'decision',
  owner_command: 'decision',
  expired: 'decision',
  forgotten: 'memory',
  // A talk page person deleted their data: ids and counts only.
  talk_data_deleted: 'memory',
  // The owner renamed or forgot a person from the web: ids and counts only.
  person_renamed: 'memory',
  person_forgotten: 'memory',
  notes_write: 'memory',
  proposal: 'memory',
  heartbeat: 'heartbeat',
  job_run: 'heartbeat',
  nightly: 'nightly',
  backup: 'backup',
  user_tool_created: 'user_tools',
  user_tool_updated: 'user_tools',
  user_tool_removed: 'user_tools',
  user_tool_rejected: 'user_tools',
  shell_modified: 'tools',
  outreach_decision: 'decision',
  weekly: 'memory',
  merge_proposed: 'memory',
  backup_local: 'backup',
  backup_check: 'backup',
  restore_test: 'backup',
  // Failures stay with their job's lines (the Backup page's history) and still go out as alerts.
  backup_failed: 'backup',
  backup_check_failed: 'backup',
  restore_test_failed: 'backup',
  // A step a restart stopped: it runs again by itself, so no alert.
  backup_interrupted: 'backup',
  delivery_recovered: 'result',
  delivery_queued: 'decision',
  ignored_not_allowed: 'decision',
  dm_not_allowed: 'decision',
  enrichment_dropped: 'decision',
  admin_request: 'result',
  persona_epoch: 'memory',
  promise_closed: 'memory',
  memory_reverted: 'memory',
  mind_research: 'memory',
  mind_opinion: 'memory',
  mind_project: 'memory',
  mind_video_idea: 'memory',
  production: 'result',
  mind_habit: 'memory',
  mind_spark: 'memory',
  job_dropped: 'decision',
  content_filter: 'decision',
  room_decision: 'decision',
  channel_initiative: 'decision',
  presence_setting: 'decision',
  job_preempted: 'decision',
  mind_tick_cap: 'heartbeat',
  // The one loop: each step is a decision; a digest writes her memory of a conversation.
  mind_step: 'decision',
  mind_digest: 'memory',
  mind_not_retried: 'decision',
  mind_stimulus_evicted: 'decision',
  // Voice channels: joining, leaving and being talked over are decisions, never what was said.
  voice_joined: 'decision',
  voice_left: 'decision',
  voice_barge_in: 'decision',
  // mind_gave_up (a stimulus let go after its retries) stays an alert: the owner should know.
  // Everything else (fallback, budget_*, reply_held, output_held, delivery_failed,
  // send_failed, run_failed, turn_failed, reminder_failed, promise_unrecorded,
  // context_reduced, reasoning_forced, …) is an alert.
};

const EMOJI: Record<ActivityLogCategory, string> = {
  heartbeat: '💓',
  result: '📝',
  decision: '🧭',
  memory: '🧠',
  tools: '🔧',
  user_tools: '🛠',
  cost: '💸',
  alert: '⚠️',
  nightly: '🌙',
  backup: '📦',
};

/** Values safe for the activity log: short codes, numbers, booleans. Free text never goes in. */
const CODE = /^[a-z0-9][a-z0-9_.:/-]{0,59}$/i;
const SAFE_KEYS = [
  'reason',
  'code',
  'level',
  'decision',
  'origin',
  'model',
  'from',
  'to',
  'role',
  'kind',
  'mode',
  'status',
  'attempts',
  'count',
  'chars',
  'similarity',
  'effort',
  'fromTokens',
  'limitTokens',
  'rule',
  'outcome',
  'initiative',
  'hint',
  'hour',
  'person',
  'eventId',
  'job',
  'tool',
  'closed',
  'summarized',
  'failed',
  'pruned',
  'lines',
  'delta',
  'compartments',
  'episodes',
  'merged',
  'archived',
  'rolled',
  'target',
  'snapshot',
  'proposed',
  'proposal',
  'facts',
  'factsFailed',
  'quiet',
  'reflection',
  'self',
  'threads',
  'pooled',
  'action',
  'epoch',
  'shares',
  'notes',
  'request',
  'promise',
  'percent',
  'total',
  'node',
  'change',
  'memory',
  'rev',
  'production',
  'front',
  'layer',
  'trigger',
  'gate',
  'value',
  'stepsToday',
  'key',
  'messages',
  'memories',
  'nodes',
  'sessions',
];
// A key listed twice would print twice: keep SAFE_KEYS unique (checked by a test).

/**
 * Whether an entry goes to the alerts channel: every `alert`, and a failed
 * backup, repository check or restore test (kept in the backup category).
 */
export function isAlertEntry(e: { category: string; type: string }): boolean {
  return e.category === 'alert' || (e.category === 'backup' && e.type.endsWith('_failed'));
}

/** Deep link of a run in the viewer, when a base URL is configured. */
export function viewerRunLink(base: string | undefined, runId: string | undefined): string | null {
  if (base === undefined || runId === undefined || runId === '') return null;
  return `${base.replace(/\/+$/, '')}/runs/${encodeURIComponent(runId)}`;
}

/**
 * An activity log line for a notice. Built from the type, the lane name, the run id
 * and code-like fields only, so private content cannot reach it.
 */
export function activityLogEntryOf(
  n: NoticeLike,
  opts: { laneLabel?: (lane: string) => string; viewerBaseUrl?: string },
): Omit<ActivityLogEntry, 'id' | 'time'> {
  const category = CATEGORY[n.type] ?? 'alert';
  const lane =
    typeof n.lane === 'string' ? n.lane : typeof n.channel === 'string' ? n.channel : null;
  const runId = typeof n.runId === 'string' && n.runId !== '' ? n.runId : null;
  const parts: string[] = [`${EMOJI[category]} ${n.type.replace(/_/g, ' ')}`];
  if (lane !== null) parts.push(opts.laneLabel ? opts.laneLabel(lane) : lane);
  for (const k of SAFE_KEYS) {
    const v = n[k];
    if (typeof v === 'number' || typeof v === 'boolean') parts.push(`${k} ${String(v)}`);
    else if (typeof v === 'string' && CODE.test(v)) parts.push(`${k} ${v}`);
  }
  // Lists of ids (memory ids of a consolidation): codes only, capped.
  if (Array.isArray(n.ids)) {
    const ids = n.ids.filter((x): x is string => typeof x === 'string' && CODE.test(x));
    if (ids.length > 0)
      parts.push(
        `ids ${ids.slice(0, 40).join(',')}${ids.length > 40 ? ` (+${String(ids.length - 40)})` : ''}`,
      );
  }
  // An error keeps only its leading code (`all_models_failed: …` → `all_models_failed`).
  if (typeof n.error === 'string') {
    const code = /^([a-z][a-z0-9_]{2,40})\b/.exec(n.error)?.[1];
    if (code !== undefined) parts.push(`error ${code}`);
  }
  if (runId !== null) parts.push(`run ${runId}`);
  return {
    category,
    type: n.type,
    lane,
    runId,
    text: parts.join(' · '),
    link: viewerRunLink(opts.viewerBaseUrl, runId ?? undefined),
  };
}
