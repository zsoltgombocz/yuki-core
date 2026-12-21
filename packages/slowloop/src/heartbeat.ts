import { formatHhMm, zonedParts, type Clock, type Logger, type PersonId } from '@yuki/kernel';
import type { JobRepository } from '@yuki/memory';
import { PUBLIC, privateTo, type Audience, type MindNode } from '@yuki/memory';
import { habitData, type Habits } from './mind-habits.js';
import { lastJsonObject, type BackgroundRun } from './background.js';
import {
  decideGate,
  gateStateSchema,
  type Activity,
  type GateConfig,
  type GateDecision,
} from './gate.js';
import type { Initiative } from './initiative.js';
import { RESEARCH_NO_SHELL, type MindLoop, type MindWork } from './mind.js';
import {
  KEEP_OUTREACH_HISTORY,
  OUTREACH_KINDS,
  outreachHistorySchema,
  outreachOptions,
  planOutreach,
  type OutreachConfig,
  type OutreachHistoryEntry,
  type OutreachKind,
  type OutreachKindRule,
  type OutreachOptions,
  type OutreachPlan,
} from './outreach.js';
import { z } from 'zod';

/** Why a person is not offered for outreach this hour (activity log code). */
export type OutreachBlock =
  'quiet_hours' | 'busy' | 'conversation_active' | 'talked_recently' | 'min_gap' | 'unanswered';

/**
 * Natural restraint: after this many outreaches in a row that the person has
 * not answered, she does not write to them first again until they write.
 */
export const UNANSWERED_OUTREACH_LIMIT = 2;

/** Activity log notices of the heartbeat (codes and ids only). */
export type HeartbeatNotice =
  | {
      type: 'heartbeat';
      hour: string;
      mode: string;
      kind?: string;
      runId?: string;
    }
  | {
      /** One kind of heartbeat took more than the warning share of the last 24 hours. */
      type: 'heartbeat_imbalance';
      kind: HeartbeatGroup;
      /** Percent of the window's heartbeats. */
      percent: number;
      total: number;
    }
  | {
      type: 'outreach_decision';
      runId: string;
      hour: string;
      /** `outreach`: a request was submitted; `none`: she chose not to; `rejected`: code refused her choice. */
      decision: 'outreach' | 'none' | 'rejected';
      /** Whether the run kept something for someone with share_later. */
      pooled: boolean;
      /** People offered for outreach this hour. */
      count: number;
      person?: PersonId;
      kind?: OutreachKind;
      /** Why code refused or changed her choice. */
      rule?: OutreachKindRule | OutreachBlock | 'unknown_person' | 'not_submitted';
    };

/** An open promise Yuki made, and whose compartment it lives in. */
export type OpenPromise = {
  id: string;
  content: string;
  person: { id: PersonId; name: string } | null;
  /** It waits on the person or someone else: only a conversation with them moves it. */
  waitingOnOther?: boolean;
  /** Not before this time (ISO). */
  dueAt?: string;
  /** When a heartbeat last worked on it (ISO). */
  heartbeatAt?: string;
};

/** The coarse kind of a heartbeat, as the balance counts it. */
export type HeartbeatGroup = 'promise' | 'roam' | 'inner' | 'rest';

/** One heartbeat in the balance log. */
export const heartbeatLogEntrySchema = z.object({
  at: z.string(),
  kind: z.string(),
  group: z.enum(['promise', 'roam', 'inner', 'rest']),
});
/** One heartbeat in the balance log. */
export type HeartbeatLogEntry = z.infer<typeof heartbeatLogEntrySchema>;

/** The heartbeats of the last 24 hours by kind, and the one that dominates them, if any. */
export type HeartbeatBalance = {
  total: number;
  counts: Record<HeartbeatGroup, number>;
  dominant: { kind: HeartbeatGroup; percent: number } | null;
};

const DAY_MS = 86_400_000;
/** Fewer heartbeats than this in 24 hours are too few to call one kind dominant. */
const BALANCE_MIN_HEARTBEATS = 6;
/**
 * Heartbeats kept in the balance log: about a month of hourly heartbeats, so
 * an analysis of a range can count them. The balance itself reads only the
 * last 24 hours.
 */
export const HEARTBEAT_LOG_KEEP = 750;
const KEEP_KINDS_LOG = HEARTBEAT_LOG_KEEP;

/** The heartbeat balance log in the job state (missing or broken: empty). */
export function heartbeatLog(state: unknown): HeartbeatLogEntry[] {
  const raw = (state as { kinds_log?: unknown } | undefined)?.kinds_log;
  const r = z.array(heartbeatLogEntrySchema).safeParse(raw ?? []);
  return r.success ? r.data : [];
}

/**
 * Count the last 24 hours' heartbeats by kind; a kind above `warnShare` of
 * them (with at least a few heartbeats in the window) dominates.
 */
export function heartbeatBalance(
  log: readonly HeartbeatLogEntry[],
  nowMs: number,
  warnShare: number,
): HeartbeatBalance {
  const counts: Record<HeartbeatGroup, number> = { promise: 0, roam: 0, inner: 0, rest: 0 };
  let total = 0;
  for (const e of log) {
    const age = nowMs - Date.parse(e.at);
    if (!(age >= 0 && age < DAY_MS)) continue;
    counts[e.group]++;
    total++;
  }
  let dominant: HeartbeatBalance['dominant'] = null;
  if (total >= BALANCE_MIN_HEARTBEATS)
    for (const k of Object.keys(counts) as HeartbeatGroup[])
      if (counts[k] / total > warnShare)
        dominant = { kind: k, percent: Math.round((counts[k] / total) * 100) };
  return { total, counts, dominant };
}

/** Settings of the promise heartbeats (`slowloop.promises`). */
export type PromiseHeartbeatConfig = {
  heartbeat_gap_hours: number;
  heartbeat_max_share: number;
};

/**
 * The promise a heartbeat should work on now, if any. Only one she can act on
 * herself (not waiting on someone else, its due time reached), not worked on
 * by a heartbeat in the last `heartbeat_gap_hours`, and only while promise
 * heartbeats stay within about `heartbeat_max_share` of the last 24 hours'
 * heartbeats, so roaming and inner time are never starved by a promise that
 * cannot move. The oldest eligible promise wins.
 */
export function pickPromise(
  promises: readonly OpenPromise[],
  log: readonly HeartbeatLogEntry[],
  nowMs: number,
  config: PromiseHeartbeatConfig,
): OpenPromise | undefined {
  const recent = log.filter((e) => {
    const age = nowMs - Date.parse(e.at);
    return age >= 0 && age < DAY_MS;
  });
  const done = recent.filter((e) => e.group === 'promise').length;
  // Counting this heartbeat; the first one of a day may always go to a promise.
  const allowed = Math.max(1, Math.floor(config.heartbeat_max_share * (recent.length + 1)));
  if (done >= allowed) return undefined;
  const gapMs = config.heartbeat_gap_hours * 3_600_000;
  return promises.find(
    (p) =>
      p.waitingOnOther !== true &&
      (p.dueAt === undefined || Date.parse(p.dueAt) <= nowMs) &&
      (p.heartbeatAt === undefined || nowMs - Date.parse(p.heartbeatAt) >= gapMs),
  );
}

/** Dependencies of {@link createHeartbeat}. */
export type HeartbeatDeps = {
  config: {
    timezone: string;
    heartbeat: GateConfig & { imbalance_warn_share: number };
    promises: PromiseHeartbeatConfig;
  };
  jobs: Pick<JobRepository, 'get' | 'saveState'>;
  /**
   * People Yuki may write to first (outreach not disabled), the hours since their last DM
   * message (either side), and when they last wrote in DM themselves.
   */
  people: () => {
    id: PersonId;
    name: string;
    hoursSinceLastMessage: number;
    lastHeardAt?: string;
    /** They are doing a time-bound activity they told her about until then (epoch ms). */
    busyUntilMs?: number;
  }[];
  /** Open promises, oldest first, with how far each can go on its own. */
  openPromises: () => OpenPromise[];
  /** Record that a heartbeat worked on a promise now. */
  markPromiseHeartbeat: (id: string) => void;
  initiative: Initiative;
  /** The mind loop: a roam hour becomes its mind work (research a ready question, or discover). */
  mind?: Pick<MindLoop, 'chooseWork' | 'afterWork' | 'abandonWork'>;
  /** Her habits: inner time runs a due habit chosen by strength (absent: the weighted activities). */
  habits?: Pick<Habits, 'pick' | 'ran' | 'rate'>;
  /** Open, unexpired threads of a person, newest first, as the person may see them. */
  openThreads: (person: PersonId) => { id: string; text: string }[];
  /** The person's share pool. */
  sharePool: {
    next: (person: PersonId) => { id: string; item: string; why: string; url?: string } | undefined;
    markUsed: (id: string) => void;
  };
  /** The share rule and the gentle check-in pressure (`slowloop.outreach`). */
  outreach: OutreachConfig & { checkin_after_hours: number };
  /**
   * The proactive rules as far as the offer is concerned: who is not offered
   * now. The orchestrator still enforces them on the request.
   */
  proactive: {
    inQuietHours: () => boolean;
    conversationActiveMinutes: number;
    minGapMinutes: number;
  };
  run: BackgroundRun;
  /** Store a `today` line with the given audience (the run's compartment). */
  writeToday: (text: string, audience: Audience) => void;
  notify: (n: HeartbeatNotice) => void;
  clock: Clock;
  random: () => number;
  logger: Logger;
};

/** Job name and state key of the heartbeat in `jobs`. */
export const HEARTBEAT_JOB = 'heartbeat';
/** Outreach decisions kept in the state. */
const KEEP_OUTREACH = 48;

const kindsStateSchema = z.record(z.string(), z.array(outreachHistorySchema));

const ACTIVITY_TEXT: Record<Activity, string> = {
  reflect: 'Think over your day and yourself: what you noticed, what you feel about it.',
  people_threads:
    "Review this person's open threads: close what is resolved, and if something they said makes you curious, add a curiosity (remember, kind curiosity).",
  voice_check:
    'Look at a few of your recent messages and check them against how you want to sound.',
  connect_two_notes:
    'Pick two of your notes and find a real connection between them; write it down as a note.',
  my_day:
    'Look at what your Today and logs show about your own day so far and say what you think of it. Only what they show: no activities they do not record.',
  own_question:
    'Follow a question of your own: look it up if needed and write what you found as a note.',
  creative: 'Make something small: a few lines, an idea, a sketch in words. Save it as a note.',
};

const KIND_TEXT = [
  'Kinds: follow_up = ask how something going on in their life went or is going (one of their open threads; code picks it);',
  'check_in = a light hello, how they are or what they are up to;',
  'ask_opinion = ask what they think about something from your own day, notes or curiosities;',
  'share = send them something you kept for them with share_later (code picks it).',
].join(' ');

const UNANSWERED_TEXT =
  'If your last message to someone is still unanswered, they may just be busy: you can wait, or write again. When you write, you will see what you sent and can refer back to it lightly or bring something new while acknowledging it; never as if it had not happened.';

/** One person in the outreach step of a heartbeat. */
type Candidate = {
  id: PersonId;
  name: string;
  hours: number;
  options: OutreachOptions;
  blocked?: { code: OutreachBlock; text: string };
  /** Her last outreach to them, and how many in a row they have not answered. */
  last?: { kind: OutreachKind; at: string };
  unanswered: number;
};

/** "about 8 h ago", "25 min ago", or no DM yet. */
function ago(hours: number): string {
  if (!Number.isFinite(hours)) return 'you have not talked in DM yet';
  if (hours < 1) return `last talked ${String(Math.max(1, Math.round(hours * 60)))} min ago`;
  return `last talked about ${String(Math.round(hours))} h ago`;
}

/** "about 3 h ago" / "25 min ago" for an ISO time. */
function sinceText(iso: string, nowMs: number): string {
  const min = Math.max(1, Math.round((nowMs - Date.parse(iso)) / 60_000));
  return min < 60 ? `${String(min)} min ago` : `about ${String(Math.round(min / 60))} h ago`;
}

/**
 * The outreach step of the heartbeat prompt: who she could
 * write to, what is open with them as counts only (thread and pool texts are
 * private to that person and the run may be public: code attaches them to the
 * request), and a gentle lean towards a check-in the longer the silence.
 */
export function outreachStep(
  people: readonly Candidate[],
  checkinAfterHours: number,
  nowMs: number,
): string {
  const open = people.filter((p) => p.blocked === undefined);
  const lines = [
    '2. Outreach: decide whether to write to someone now. It is your call, as a friend would: write when you have something to say or want to hear from them, and "null" is fine when you do not.',
    KIND_TEXT,
    UNANSWERED_TEXT,
  ];
  if (people.length === 0) lines.push('There is no one you can write to first.');
  else if (open.length === 0)
    lines.push(
      `No one this hour: ${people.map((p) => `${p.name} (${p.blocked?.text ?? 'not now'})`).join('; ')}.`,
    );
  else {
    lines.push('People:');
    for (const p of people) {
      if (p.blocked) {
        lines.push(`- ${p.name}: not now (${p.blocked.text}).`);
        continue;
      }
      const facts = [
        ago(p.hours),
        ...(p.options.openThreads > 0
          ? [
              `${String(p.options.openThreads)} open thread${p.options.openThreads > 1 ? 's' : ''} you have not followed up`,
            ]
          : ['no open threads']),
        ...(p.options.share ? ['something kept to share'] : []),
        ...(p.last
          ? [
              `your last message to them (${p.last.kind}, ${sinceText(p.last.at, nowMs)}) ${p.unanswered > 0 ? 'is still unanswered' : 'was answered'}`,
            ]
          : []),
      ];
      lines.push(
        `- ${p.name}: ${facts.join('; ')}. You may choose: ${p.options.kinds.join(', ')}.`,
      );
      if (Number.isFinite(p.hours) && p.hours >= checkinAfterHours)
        lines.push(
          p.hours >= 2 * checkinAfterHours
            ? `  You have not talked for about ${String(Math.round(p.hours))} hours. A friend would have said something by now: write to them (check_in or ask_opinion if nothing else), unless you have a real reason not to.`
            : `  It has been about ${String(Math.round(p.hours))} hours: a short check_in or ask_opinion would be natural now, unless you have a reason not to.`,
        );
    }
  }
  return lines.join('\n');
}

/** The final JSON line of a heartbeat; `extra` adds the mind work's fields. */
function finalJson(extra?: string, outreach = true): string {
  return [
    `${outreach ? '3' : '2'}. Finish with one JSON object on the last line, nothing after it:`,
    `{"today": "<one or two sentences: what you did in this run with your tools and what you thought>", "reason": "<why you kept something for someone or did not>"${outreach ? ', "outreach": {"person": "<a name from the list>", "kind": "follow_up|check_in|ask_opinion|share", "reason": "<why you want to write to them now>"} or null' : ''}${extra ? `, ${extra}` : ''}}`,
    'Never describe an activity you did not do in this run with a tool: no reading, writing, walks, habits or plans that no tool call shows. Your today line is written by code from this.',
  ].join('\n');
}

const SHARE_STEP =
  '1. If you found something a particular person would genuinely enjoy, keep it for them with share_later (it is not sent now; you may share it when you next reach out to them). The question is "would they like this?", not "is it urgent?".';

/** Her outreach choice in the final JSON. */
const outreachChoiceSchema = z.object({
  person: z.string().trim().min(1),
  kind: z.enum([...OUTREACH_KINDS, 'none']),
  reason: z.string().optional(),
});

/**
 * The `today` line of a heartbeat, grounded in the run's tool records: the model's sentence is kept only when the run did something with a
 * tool, and the tools used are appended; a run without a successful tool call
 * gets a factual line only, so a day is never invented.
 */
export function groundedTodayLine(
  kind: string,
  toolCalls: readonly { name: string; ok: boolean }[],
  modelText: string | undefined,
): string {
  const used = new Map<string, number>();
  for (const c of toolCalls) if (c.ok) used.set(c.name, (used.get(c.name) ?? 0) + 1);
  if (used.size === 0) return `${kind} hour: no tool used, nothing read or written`;
  const tools = [...used].map(([n, k]) => (k > 1 ? `${n}×${String(k)}` : n)).join(', ');
  const text = modelText?.trim() ? modelText.trim().slice(0, 400) : `${kind} hour`;
  return `${text} [${tools}]`;
}

/**
 * The hourly heartbeat: the gate decides the hour's work (once
 * per hour), an open promise she can act on now takes priority over roaming
 * and inner time within its share of the day ({@link pickPromise}), then
 * a background run does the work and, every time, decides whether to write to
 * someone. Code enforces the mandatory steps: the `today` line
 * is written by code, grounded in the run's tool records
 * ({@link groundedTodayLine}; the model has no `today_log` here); the
 * outreach choice is checked against who is offered and the kind rules
 * ({@link planOutreach}) before the request goes out, and every decision is
 * recorded with its reason.
 */
/**
 * A job of the unified scheduler that used to be part of an hour: the outreach
 * decision, a step on an open promise, or a habit run. Only the outreach job
 * carries the outreach step.
 */
export type HeartbeatJob =
  | { kind: 'outreach' }
  | { kind: 'promise'; promise: OpenPromise }
  | { kind: 'habit'; habit: MindNode };

/** One planned heartbeat-style run (an hour of the old loop, or a job of the unified scheduler). */
type ExecPlan = {
  now: Date;
  nowMs: number;
  hour: string;
  kind: string;
  audience: Audience;
  person?: { id: PersonId; name: string };
  task: string;
  work?: MindWork;
  habit?: MindNode;
  noWeb: boolean;
  people: Candidate[];
  /** What the heartbeat notice reports as the mode. */
  mode: string;
  group: HeartbeatGroup;
  /** Include the outreach step (and act on her choice). */
  outreach: boolean;
  label: string;
  signal?: AbortSignal;
};

export function createHeartbeat(deps: HeartbeatDeps): {
  run: () => Promise<string>;
  job: (spec: HeartbeatJob, signal?: AbortSignal) => Promise<string>;
} {
  const historyState = (): Record<string, OutreachHistoryEntry[]> => {
    const raw = (deps.jobs.get(HEARTBEAT_JOB)?.state as { outreach_kinds?: unknown } | undefined)
      ?.outreach_kinds;
    const r = kindsStateSchema.safeParse(raw ?? {});
    return r.success ? r.data : {};
  };
  /** Keep the kind (and the thread or item it used) so it is not offered twice. */
  const recordOutreach = (person: PersonId, plan: OutreachPlan): void => {
    if (plan.share) deps.sharePool.markUsed(plan.share.id);
    const all = historyState();
    const ref = plan.thread?.id ?? plan.share?.id;
    all[person] = [
      ...(all[person] ?? []),
      { kind: plan.kind, at: deps.clock.now().toISOString(), ...(ref ? { ref } : {}) },
    ].slice(-KEEP_OUTREACH_HISTORY);
    const latest = deps.jobs.get(HEARTBEAT_JOB)?.state as Record<string, unknown> | undefined;
    deps.jobs.saveState(HEARTBEAT_JOB, { ...(latest ?? {}), outreach_kinds: all });
  };
  /** Who she could write to this hour, with what is open and what blocks it. */
  const candidates = (): Candidate[] => {
    const history = historyState();
    const quiet = deps.proactive.inQuietHours();
    const nowMs = deps.clock.nowMs();
    return deps.people().map((p) => {
      const share = deps.sharePool.next(p.id);
      const past = history[p.id] ?? [];
      const options = outreachOptions({
        history: past,
        threads: deps.openThreads(p.id),
        ...(share ? { share } : {}),
        config: deps.outreach,
      });
      const lastAt = past.at(-1)?.at;
      const sinceSelfMin = lastAt === undefined ? Infinity : (nowMs - Date.parse(lastAt)) / 60_000;
      // Outreaches after the person last wrote are unanswered.
      const heard = p.lastHeardAt === undefined ? -Infinity : Date.parse(p.lastHeardAt);
      let unanswered = 0;
      for (let i = past.length - 1; i >= 0; i--) {
        const at = past[i]?.at;
        if (at === undefined || Date.parse(at) <= heard) break;
        unanswered++;
      }
      const last = past.at(-1);
      const minutes = p.hoursSinceLastMessage * 60;
      const blocked: Candidate['blocked'] = quiet
        ? { code: 'quiet_hours', text: 'quiet hours' }
        : p.busyUntilMs !== undefined && p.busyUntilMs > nowMs
          ? {
              code: 'busy',
              text: `they are doing something they told you about until about ${formatHhMm(new Date(p.busyUntilMs), deps.config.timezone)}: ask how it went after`,
            }
          : minutes < deps.proactive.conversationActiveMinutes
            ? { code: 'conversation_active', text: 'you are talking with them right now' }
            : p.hoursSinceLastMessage < deps.config.heartbeat.initiative_min_hours
              ? { code: 'talked_recently', text: ago(p.hoursSinceLastMessage) }
              : sinceSelfMin < deps.proactive.minGapMinutes
                ? {
                    code: 'min_gap',
                    text: `you wrote to them first ${String(Math.round(sinceSelfMin))} min ago`,
                  }
                : unanswered >= UNANSWERED_OUTREACH_LIMIT
                  ? {
                      code: 'unanswered',
                      text: `your last ${String(unanswered)} messages to them are still unanswered: wait until they write`,
                    }
                  : undefined;
      return {
        id: p.id,
        name: p.name,
        hours: p.hoursSinceLastMessage,
        options,
        ...(blocked ? { blocked } : {}),
        ...(last ? { last: { kind: last.kind, at: last.at } } : {}),
        unanswered,
      };
    });
  };
  /**
   * Add this heartbeat to the balance log, and warn once a day when one kind
   * has taken more than the warning share of the last 24 hours.
   */
  const recordKind = (kind: string, group: HeartbeatGroup, nowMs: number): void => {
    const latest = stateObject(deps.jobs.get(HEARTBEAT_JOB)?.state);
    const log = [...heartbeatLog(latest), { at: new Date(nowMs).toISOString(), kind, group }].slice(
      -KEEP_KINDS_LOG,
    );
    const balance = heartbeatBalance(log, nowMs, deps.config.heartbeat.imbalance_warn_share);
    const warnedAt =
      typeof latest.imbalance_warned_at === 'string' ? Date.parse(latest.imbalance_warned_at) : NaN;
    const warn =
      balance.dominant !== null && !(nowMs - warnedAt < DAY_MS) ? balance.dominant : undefined;
    deps.jobs.saveState(HEARTBEAT_JOB, {
      ...latest,
      kinds_log: log,
      ...(warn ? { imbalance_warned_at: new Date(nowMs).toISOString() } : {}),
    });
    if (warn)
      deps.notify({
        type: 'heartbeat_imbalance',
        kind: warn.kind,
        percent: warn.percent,
        total: balance.total,
      });
  };
  /** One background run of a planned job: its task, the share step, the outreach step when asked, and the records. */
  const execute = async (plan: ExecPlan): Promise<string> => {
    const {
      now,
      nowMs,
      hour,
      kind,
      audience,
      person,
      task,
      work,
      habit,
      noWeb,
      people,
      mode,
      group,
      outreach,
    } = plan;
    const instruction = [
      `Heartbeat ${formatHhMm(now, deps.config.timezone)}.`,
      task,
      '',
      'Mandatory, every time:',
      SHARE_STEP,
      ...(outreach ? [outreachStep(people, deps.outreach.checkin_after_hours, now.getTime())] : []),
      finalJson(work?.json, outreach),
    ].join('\n');

    let runId: string | undefined;
    let workApplied = false;
    try {
      const result = await deps.run({
        job: 'heartbeat',
        instruction,
        ...(plan.signal ? { signal: plan.signal } : {}),
        audience,
        ...(person ? { person } : {}),
        // The today line is written by code from the run's tool records, never by the model.
        // Notes are public: a private run (a promise or people_threads) cannot write them.
        // Heartbeats never message anyone directly: outreach goes out as a request.
        // A research hour reads arbitrary pages for her own question: no shell (RESEARCH_NO_SHELL).
        excludeTools: [
          'today_log',
          'send_message',
          ...(audience.kind === 'public' ? [] : ['notes_write']),
          ...(work?.kind === 'research' ? RESEARCH_NO_SHELL : []),
          ...(noWeb ? ['web_search', 'web_fetch'] : []),
        ],
      });
      runId = result.runId;
      const final = lastJsonObject(result.reply);
      deps.writeToday(
        groundedTodayLine(
          kind,
          result.toolCalls,
          typeof final?.today === 'string' ? final.today : undefined,
        ),
        audience,
      );
      if (work && deps.mind) {
        deps.mind.afterWork(work, final, result);
        workApplied = true;
      }
      if (habit && deps.habits) {
        deps.habits.ran(habit.id, PUBLIC, result.runId);
        // Rated by her alone from what she did: no one's replies or reactions go into it.
        const used = [...new Set(result.toolCalls.filter((c) => c.ok).map((c) => c.name))];
        const did = `${typeof final?.today === 'string' ? final.today : 'no summary'}${used.length > 0 ? ` (tools: ${used.join(', ')})` : ''}`;
        try {
          await deps.habits.rate(habit.id, PUBLIC, did, result.runId);
        } catch {
          // A failed rating leaves the strength as it was.
        }
      }
      if (outreach) {
        const pooled = result.toolCalls.some((c) => c.name === 'share_later' && c.ok);
        const reason =
          typeof final?.reason === 'string' && final.reason.trim() !== ''
            ? final.reason.trim().slice(0, 500)
            : 'no reason given';
        const choice = outreachChoiceSchema.safeParse(final?.outreach);
        const outcome = decideChoice(choice.success ? choice.data : undefined, people);
        let decided: Extract<HeartbeatNotice, { type: 'outreach_decision' }>['decision'] =
          outcome.decision;
        let rule: Extract<HeartbeatNotice, { type: 'outreach_decision' }>['rule'] = outcome.rule;
        if (outcome.decision === 'outreach') {
          const why = choice.success ? choice.data.reason?.trim() : undefined;
          // Her reason travels as a note for the message, only when the recipient may see what it was written from.
          const eventId = deps.initiative.submit(
            outcome.person,
            hour,
            why !== undefined && why !== ''
              ? { text: why.slice(0, 500), visibility: result.taint }
              : undefined,
            outcome.plan,
          );
          if (eventId !== undefined) recordOutreach(outcome.person, outcome.plan);
          else {
            decided = 'rejected';
            rule = 'not_submitted';
          }
        }
        const outreachReason =
          choice.success && choice.data.reason !== undefined
            ? choice.data.reason.trim().slice(0, 500)
            : undefined;
        const entry = {
          hour,
          runId: result.runId,
          decision: decided,
          pooled,
          reason,
          ...(outcome.person !== undefined ? { person: outcome.person } : {}),
          ...(outcome.plan ? { kind: outcome.plan.kind } : {}),
          ...(rule !== undefined ? { rule } : {}),
          ...(outreachReason ? { outreach_reason: outreachReason } : {}),
        };
        const latest = deps.jobs.get(HEARTBEAT_JOB)?.state as Record<string, unknown> | undefined;
        const kept = Array.isArray(latest?.outreach) ? (latest.outreach as unknown[]) : [];
        deps.jobs.saveState(HEARTBEAT_JOB, {
          ...(latest ?? {}),
          outreach: [...kept, entry].slice(-KEEP_OUTREACH),
        });
        deps.notify({
          type: 'outreach_decision',
          runId: result.runId,
          hour,
          decision: decided,
          pooled,
          count: people.filter((c) => c.blocked === undefined).length,
          ...(outcome.person !== undefined ? { person: outcome.person } : {}),
          ...(outcome.plan ? { kind: outcome.plan.kind } : {}),
          ...(rule !== undefined ? { rule } : {}),
        });
      }
    } finally {
      // A run that broke off before its result gives this hour's web slot back.
      if (work && !workApplied) deps.mind?.abandonWork(work);
      deps.notify({
        type: 'heartbeat',
        hour,
        mode,
        kind,
        ...(runId !== undefined ? { runId } : {}),
      });
      recordKind(kind, group, nowMs);
    }
    return plan.label;
  };
  /** The local hour key of now. */
  const hourKey = (now: Date): string => {
    const p = zonedParts(now, deps.config.timezone);
    return `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(p.hour).padStart(2, '0')}`;
  };
  return {
    async job(spec, signal) {
      const now = deps.clock.now();
      const base = {
        now,
        nowMs: now.getTime(),
        hour: hourKey(now),
        noWeb: false,
        ...(signal ? { signal } : {}),
      };
      if (spec.kind === 'outreach')
        return execute({
          ...base,
          kind: 'outreach',
          audience: PUBLIC,
          task: 'No work of your own in this run: just the steps below.',
          people: candidates(),
          mode: 'rest',
          group: 'rest',
          outreach: true,
          label: 'outreach_check',
        });
      if (spec.kind === 'promise') {
        const promise = spec.promise;
        deps.markPromiseHeartbeat(promise.id);
        const person = promise.person ?? undefined;
        return execute({
          ...base,
          kind: 'promise',
          audience: person ? privateTo(person.id) : PUBLIC,
          ...(person ? { person } : {}),
          task: `Open promise (id ${promise.id}): "${promise.content}". If you can do it now on your own (for example read something), do it, then mark it with promise_done and id ${promise.id}. If it waits on ${person ? person.name : 'someone'} or anyone else, mark it with promise_update, id ${promise.id}, status waiting_on_other.${person ? ' This run is private to them: keep what you found with remember (kind note or person_fact), not in notes.' : ''}`,
          people: [],
          mode: 'promise',
          group: 'promise',
          outreach: false,
          label: 'promise_step',
        });
      }
      const habit = spec.habit;
      const builtin = habitData(habit).builtin;
      let audience: Audience = PUBLIC;
      let person: { id: PersonId; name: string } | undefined;
      if (builtin === 'people_threads') {
        const all = deps.people();
        const pick = all[Math.floor(deps.random() * all.length)];
        if (pick) {
          person = { id: pick.id, name: pick.name };
          audience = privateTo(pick.id);
        }
      }
      return execute({
        ...base,
        kind: builtin ?? 'habit',
        audience,
        ...(person ? { person } : {}),
        habit,
        task:
          builtin !== undefined
            ? `Inner time: ${ACTIVITY_TEXT[builtin]}`
            : `Inner time, a habit of yours ("${habit.title}"): ${habitData(habit).task || habit.body}`,
        people: [],
        mode: 'inner',
        group: 'inner',
        outreach: false,
        label: `habit ${builtin ?? habit.id}`,
      });
    },
    async run() {
      const now = deps.clock.now();
      const p = zonedParts(now, deps.config.timezone);
      const hour = `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}T${String(p.hour).padStart(2, '0')}`;
      const raw = deps.jobs.get(HEARTBEAT_JOB)?.state;
      const parsedState = gateStateSchema.safeParse(raw ?? {});
      const state = parsedState.success ? parsedState.data : gateStateSchema.parse({});
      const gate = decideGate({
        state,
        hour,
        now,
        config: deps.config.heartbeat,
        random: deps.random,
      });
      const decision: GateDecision = gate.decision;
      const nowMs = now.getTime();
      // What to do: a promise she can act on now, within its share of the day, else the gate's mode.
      const promise =
        decision.mode === 'rest'
          ? undefined
          : pickPromise(deps.openPromises(), heartbeatLog(raw), nowMs, deps.config.promises);
      // A promise taking a roam hour is no roam: the roam gap does not start from it.
      const gateState =
        promise && decision.mode === 'roam' && !gate.reused
          ? { ...gate.state, lastRoamAt: state.lastRoamAt }
          : gate.state;
      deps.jobs.saveState(HEARTBEAT_JOB, { ...stateObject(raw), ...gateState });
      if (promise) deps.markPromiseHeartbeat(promise.id);
      const people = candidates();

      let kind: string =
        decision.mode === 'inner' ? (decision.activity ?? 'reflect') : decision.mode;
      let audience: Audience = PUBLIC;
      let person: { id: PersonId; name: string } | undefined;
      let task: string;
      let work: MindWork | undefined;
      let habit: MindNode | undefined;
      let noWeb = false;
      // A roam hour of the mind's holds this hour's web slot, when it is free.
      if (!promise && decision.mode === 'roam' && deps.mind) work = deps.mind.chooseWork();
      if (promise) {
        kind = 'promise';
        person = promise.person ?? undefined;
        audience = person ? privateTo(person.id) : PUBLIC;
        // The id is given so promise_done can close it (run 01M9QZDR4EAKTF1649JBG46K7J had none to use).
        task = `Open promise first (id ${promise.id}): "${promise.content}". If you can do it now on your own (for example read something), do it, then mark it with promise_done and id ${promise.id}. If it waits on ${person ? person.name : 'someone'} or anyone else (an answer, a decision, something they must do first), mark it with promise_update, id ${promise.id}, status waiting_on_other: it comes back when you talk with them, and your hours stay your own.${person ? ' This run is private to them: keep what you found with remember (kind note or person_fact), not in notes.' : ''}`;
      } else if (decision.mode === 'roam' && deps.mind && work === undefined) {
        // This hour's web slot is taken (the mind used it, quiet hours, the day's cap): no web work now.
        kind = 'reflect';
        noWeb = true;
        task = `Inner time: ${ACTIVITY_TEXT.reflect} This hour's web reading is already taken: no web this hour.`;
      } else if (work) {
        task = work.task;
        audience = work.audience;
        if (work.kind === 'research') {
          kind = 'research';
          const about = work.node.personId;
          if (about !== null && audience.kind === 'private') {
            const p = deps.people().find((x) => x.id === about);
            if (p) person = { id: p.id, name: p.name };
          }
        }
      } else if (decision.mode === 'roam') {
        task =
          'Roam: pick a topic from your interests, open curiosities or recent notes. Read at least one full article with web_fetch (not only headlines), then write a note in your own words: what it was about, what caught your attention, your opinion. If it would interest someone in particular, keep it for them with share_later.';
      } else if (decision.mode === 'inner' && deps.habits) {
        const since = nowMs - 48 * 3_600_000;
        const beats = heartbeatLog(raw).filter((e) => Date.parse(e.at) >= since).length;
        habit = deps.habits.pick(PUBLIC, beats, deps.random, p.hour);
        const builtin = habit ? habitData(habit).builtin : undefined;
        const activity = habit ? builtin : 'reflect';
        if (activity === 'people_threads') {
          const all = deps.people();
          const pick = all[Math.floor(deps.random() * all.length)];
          if (pick) {
            person = { id: pick.id, name: pick.name };
            audience = privateTo(pick.id);
          }
        }
        if (activity !== undefined) {
          kind = activity;
          task = `Inner time: ${ACTIVITY_TEXT[activity]}`;
        } else {
          kind = 'habit';
          task = `Inner time, a habit of yours ("${habit?.title ?? ''}"): ${habit ? habitData(habit).task || habit.body : ''}`;
        }
      } else if (decision.mode === 'inner') {
        const activity = decision.activity ?? 'reflect';
        if (activity === 'people_threads') {
          const all = deps.people();
          const pick = all[Math.floor(deps.random() * all.length)];
          if (pick) {
            person = { id: pick.id, name: pick.name };
            audience = privateTo(pick.id);
          }
        }
        task = `Inner time: ${ACTIVITY_TEXT[activity]}`;
      } else {
        task = 'Rest: no work of your own this hour; just the steps below.';
      }
      return execute({
        now,
        nowMs,
        hour,
        kind,
        audience,
        ...(person ? { person } : {}),
        task,
        ...(work ? { work } : {}),
        ...(habit ? { habit } : {}),
        noWeb,
        people,
        mode: decision.mode,
        group: promise ? 'promise' : noWeb ? 'inner' : decision.mode,
        outreach: true,
        label: `${kind}${gate.reused ? ' (reused)' : ''}`,
      });
    },
  };
}

/** The job state as an object (anything else: empty). */
function stateObject(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** Code's verdict on her outreach choice: who, what, or why not. */
type ChoiceOutcome =
  | { decision: 'none'; person?: undefined; plan?: undefined; rule?: undefined }
  | {
      decision: 'rejected';
      person?: PersonId;
      plan?: undefined;
      rule: OutreachBlock | 'unknown_person';
    }
  | { decision: 'outreach'; person: PersonId; plan: OutreachPlan; rule?: OutreachKindRule };

/**
 * Check her choice: the person must be one offered this hour
 * (matched by name, case ignored, or id) and not blocked; the kind goes
 * through {@link planOutreach}.
 */
function decideChoice(
  choice: z.infer<typeof outreachChoiceSchema> | undefined,
  people: readonly Candidate[],
): ChoiceOutcome {
  if (choice === undefined || choice.kind === 'none') return { decision: 'none' };
  const want = choice.person.toLowerCase();
  const matches = people.filter((p) => p.name.toLowerCase() === want || p.id === choice.person);
  const target = matches.length === 1 ? matches[0] : undefined;
  if (!target) return { decision: 'rejected', rule: 'unknown_person' };
  if (target.blocked) return { decision: 'rejected', person: target.id, rule: target.blocked.code };
  const { plan, rule } = planOutreach(choice.kind, target.options);
  return { decision: 'outreach', person: target.id, plan, ...(rule ? { rule } : {}) };
}
