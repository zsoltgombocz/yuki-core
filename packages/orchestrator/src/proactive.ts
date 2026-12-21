/** The proactive rules as names for the activity log. */
export type ProactiveRule =
  | 'quiet_hours'
  | 'activity_running'
  | 'quiet_mode'
  | 'conversation_active'
  | 'min_gap'
  | 'outreach_reduced'
  | 'outreach_disabled'
  | 'requested_by_mismatch'
  | 'became_curiosity'
  | 'approved'
  | 'approved_requested';

/** Facts the self-initiated rules look at. */
export type ProactiveFacts = {
  nowMs: number;
  inQuietHours: boolean;
  quietMode: boolean;
  /** Last message of any side in the person's lane. */
  lastLaneActivityMs: number | undefined;
  /** Last approved self-initiated message to this person. */
  lastSelfMs: number | undefined;
  outreach: 'enabled' | 'reduced' | 'disabled';
  /** Self-initiated approvals for this person today (local day). */
  approvalsToday: number;
  conversationActiveMs: number;
  minGapMs: number;
  /** End of quiet hours after `nowMs` (for deferral). */
  quietEndMs: number;
  /** Start of the next local day (for the reduced rule). */
  nextDayMs: number;
};

/** Decision for a self-initiated request. `retryAtMs` = re-schedule instead of dropping. */
export type ProactiveDecision =
  | { decision: 'approve'; rule: 'approved' }
  | { decision: 'defer'; rule: 'quiet_hours'; retryAtMs: number }
  | {
      decision: 'reject';
      rule: Exclude<ProactiveRule, 'approved' | 'approved_requested' | 'quiet_hours'>;
      retryAtMs: number;
      detail: string;
    };

const minutes = (ms: number): string => `${String(Math.round(ms / 60_000))} min`;

/** Apply proactive rules 1–6 in order (pure). */
export function decideSelfInitiated(f: ProactiveFacts): ProactiveDecision {
  // The person opted out of anything self-initiated: no deferral, no re-scheduling.
  if (f.outreach === 'disabled') {
    return {
      decision: 'reject',
      rule: 'outreach_disabled',
      retryAtMs: Infinity,
      detail: 'person does not want self-initiated messages',
    };
  }
  if (f.inQuietHours) return { decision: 'defer', rule: 'quiet_hours', retryAtMs: f.quietEndMs };
  if (f.quietMode)
    return { decision: 'reject', rule: 'quiet_mode', retryAtMs: Infinity, detail: 'mode is quiet' };
  if (
    f.lastLaneActivityMs !== undefined &&
    f.nowMs - f.lastLaneActivityMs < f.conversationActiveMs
  ) {
    return {
      decision: 'reject',
      rule: 'conversation_active',
      retryAtMs: f.lastLaneActivityMs + f.conversationActiveMs,
      detail: `conversation active (${minutes(f.nowMs - f.lastLaneActivityMs)} ago)`,
    };
  }
  if (f.lastSelfMs !== undefined && f.nowMs - f.lastSelfMs < f.minGapMs) {
    return {
      decision: 'reject',
      rule: 'min_gap',
      retryAtMs: f.lastSelfMs + f.minGapMs,
      detail: `last self-initiated message ${minutes(f.nowMs - f.lastSelfMs)} ago`,
    };
  }
  if (f.outreach === 'reduced' && f.approvalsToday >= 1) {
    return {
      decision: 'reject',
      rule: 'outreach_reduced',
      retryAtMs: f.nextDayMs,
      detail: 'person asked for fewer messages (1 per day)',
    };
  }
  return { decision: 'approve', rule: 'approved' };
}
