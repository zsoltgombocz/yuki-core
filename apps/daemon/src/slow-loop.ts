import { readInitiative } from '@yuki/observability';
import type { Agent } from '@yuki/agent';
import type { ContextBuilder } from '@yuki/context';
import type { EventBus, EventFactory, OutreachMeta, Visibility } from '@yuki/events';
import {
  formatHhMm,
  redactSecrets,
  toError,
  localDayKey,
  zonedParts,
  type Clock,
  type Config,
  type IdGenerator,
  type Logger,
  type PersonId,
} from '@yuki/kernel';
import type { VideoFormats } from '@yuki/persona';
import { inQuietHours, nextQuietEnd, parseQuietHours } from '@yuki/orchestrator';
import {
  activityUntil,
  createTaint,
  pageIn,
  effectiveOutreach,
  privateTo,
  PUBLIC,
  type Audience,
  type JobRepository,
  type MergeProposalRepository,
  type SharePoolRepository,
  type PromiseStateRepository,
  type MemoryRepository,
  type MessageRepository,
  type ActivityLogRepository,
  type PersonRepository,
  type SegmentRepository,
  type SessionRepository,
  type MindRepository,
  type ProductionRepository,
  type ContentRepository,
  type PostMetrics,
  type Percept,
} from '@yuki/memory';
import type { LlmProvider } from '@yuki/llm';
import {
  createHeartbeat,
  createInitiative,
  createMindLoop,
  createNightly,
  createContentWorker,
  createContentIdeas,
  createHabits,
  createRunner,
  pickPromise,
  heartbeatLog,
  HEARTBEAT_JOB,
  type HeartbeatJob,
  type MenuItem,
  type QueuedJob,
  type BusyWith,
  type Habits,
  type MindLoop,
  type PackageChecks,
  type ContentCheckers,
  createScheduler,
  createWebSlot,
  createWeekly,
  type BackgroundRun,
  type WebSlotStatus,
  type Compartment,
  type OpenPromise,
  listOpenPromises,
  type ScheduledJob,
  type Scheduler,
  type SessionMaterial,
  createCognitiveLoop,
  createMindStep,
  createTurnDigest,
  keptToShare,
  reachOutRequest,
  relativeTime,
  type ActExecutor,
  type CognitiveLoop,
  type DigestMaterial,
  type LoopMind,
  type MindAction,
  type QueuedStimulus,
  type StepRecorder,
} from '@yuki/slowloop';

/** Dependencies of {@link createSlowLoop}. */
export type SlowLoopDeps = {
  config: Config;
  builder: ContextBuilder;
  agent: Agent;
  memories: MemoryRepository;
  persons: PersonRepository;
  messages: MessageRepository;
  sessions: SessionRepository;
  segments: SegmentRepository;
  jobs: JobRepository;
  /** How far each open promise can go on its own. */
  promiseStates: Pick<PromiseStateRepository, 'get' | 'markHeartbeat'>;
  /** The per-person share pool. */
  sharePool: Pick<SharePoolRepository, 'nextFor' | 'markUsed' | 'purgeExpired'>;
  proposals: Pick<MergeProposalRepository, 'propose'>;
  activityLog: Pick<ActivityLogRepository, 'append'>;
  bus: Pick<EventBus, 'publish'>;
  events: EventFactory;
  mode: () => Config['orchestrator']['default_mode'];
  laneLabel: (lane: string) => string;
  nameOf: (id: PersonId | null) => string;
  /** The persona's own name in transcripts (default Yuki). */
  selfName?: string;
  /** The active persona epoch: the persona's lines before it are left out of verbatim transcripts. */
  epoch?: () => { startedAt: string } | undefined;
  dmLaneFor: (person: PersonId) => string | undefined;
  /** Extra jobs (the backup). */
  extraJobs?: ScheduledJob[];
  /** Called with a tool's name before a background job runs it (the talk page shows her reading). */
  onToolCall?: (name: string) => void;
  /** The mind loop's store, model client and daemon-side readings; absent: no mind loop. */
  mind?: {
    store: MindRepository;
    llm: LlmProvider;
    /** A front is in the foreground (a lane she took part in lately, a running turn). */
    foreground: () => boolean;
    /** USD spent on thought ticks today. */
    tickSpendToday: () => number;
    /** Her latest public mood. */
    mood: () => string | undefined;
  };
  /** The tools a background run may be offered (the capability registry); absent: all allowed. */
  backgroundTools?: (audience: Audience) => readonly string[];
  /** Names of the tools that exist (a habit may name only these). */
  toolNames?: () => readonly string[];
  /** Short-video productions (they use the mind's model client and foreground); absent: none. */
  productions?: {
    repo: ProductionRepository;
    checks: PackageChecks;
    formats: () => VideoFormats | undefined;
    ids: IdGenerator;
  };
  /** Her content hub (drafting uses the mind's model client and foreground); absent: none. */
  content?: {
    repo: ContentRepository;
    checks: ContentCheckers;
    formats: () => VideoFormats | undefined;
    /** The owner's `mode-social.md` overlay, read fresh each time. */
    socialMode: () => string | undefined;
    /** The public numbers of a posted item (audience data), for drafting to learn from. */
    metricsOf?: (nodeId: string) => readonly { metrics: PostMetrics | null }[];
  };
  /**
   * The one cognitive loop (needs the mind store): stimuli → one decision step each →
   * gated actions. Absent: no loop (only the maintenance jobs run).
   */
  loop?: {
    mind: LoopMind;
    /** Record a percept in the mind (the store's `perceive`). */
    perceive?: (p: Percept) => void;
    /** When the person's conversation stops counting as active, if it is active now. */
    conversationUntil: (person: PersonId, nowMs: number) => number | undefined;
    /** The budget guard stopped background spending. */
    budgetStopped: () => boolean;
    /**
     * A picture of her media folder by path as an audience may see it, with what it shows
     * (absent: no picture goes with a delivery).
     */
    media?: (path: string, audience: Audience) => { shows: string | null } | undefined;
    /** The pictures a run made, as an audience may see them (path and what each shows). */
    picturesOfRun?: (runId: string, audience: Audience) => { path: string; shows: string | null }[];
    /** A lane's conversation since an instant, for the turn digest. */
    material: (
      lane: string,
      sinceMs: number,
      who: { personId: PersonId; audience: Visibility },
      afterId?: string,
    ) => DigestMaterial | undefined;
    ids: IdGenerator;
    /** The persistent step log (the monitor's `mind_steps`). */
    recordStep?: StepRecorder;
  };
  clock: Clock;
  logger: Logger;
  notify: (n: { type: string } & Record<string, unknown>) => void;
  /**
   * A reply draft from a post on X (the episode of an X percept): a content item of
   * kind reply the owner approves and posts by hand. Absent: X is not read.
   */
  xReply?: (episodeId: string) => { ok: true } | { ok: false; code: string };
  random?: () => number;
};

/** Days without DM activity after which a person's private compartment is skipped at night. */
const COMPARTMENT_ACTIVE_DAYS = 2;

const sameLabel = (a: Visibility, b: Visibility): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The slow loop of the daemon: background runs (context builder +
 * agent, `slow` run kind), the heartbeat with code-submitted initiative, the
 * nightly reflection per compartment, the weekly consolidation, and the cron
 * scheduler with the missed-run policy. `!pause slow` pauses the scheduler.
 */
export function createSlowLoop(deps: SlowLoopDeps): Scheduler & {
  pause(): void;
  resume(): void;
  paused(): boolean;
  /** This hour's web slot as the Mind page shows it (null without the mind loop). */
  webSlot(): WebSlotStatus | null;
  /** Log a spark (nothing without the mind loop). */
  spark: MindLoop['spark'];
  /** Her habits (undefined without the mind loop). */
  habits: Habits | undefined;
  /** The background job running now, if it says what it is (a chat turn may be told). */
  busy(): BusyWith | undefined;
  /** The runner's waiting and running jobs. */
  queue(): QueuedJob[];
  /** The one cognitive loop (undefined without the mind store). */
  loop: CognitiveLoop | undefined;
} {
  const { config, clock } = deps;
  const tz = config.timezone;
  const log = deps.logger;

  const run: BackgroundRun = async (input) => {
    const taint = createTaint(input.audience);
    const lane = `internal:${input.job}`;
    const built = deps.builder.build({
      audience: input.audience,
      taint,
      lane,
      front: 'internal',
      mode: deps.mode(),
      foreground: false,
      budgetRole: 'background',
      turn: {
        kind: 'job',
        job: input.job,
        instruction: input.instruction,
        ...(input.person ? { person: input.person } : {}),
      },
    });
    if (!built.ok) throw new Error(`slow loop: context for ${input.job}: ${built.error.message}`);
    const recordAs =
      input.job === 'heartbeat'
        ? 'heartbeat'
        : input.job.startsWith('nightly')
          ? 'nightly'
          : 'heartbeat';
    const r = await deps.agent.run({
      kind: 'slow',
      role: input.role ?? 'background',
      origin: input.origin ?? 'slow_loop',
      purpose: input.job,
      recordAs,
      messages: built.value.messages,
      context: {
        audience: input.audience,
        taint,
        lane,
        ...(input.person ? { subject: input.person } : {}),
        ...(input.commitmentId !== undefined ? { commitmentId: input.commitmentId } : {}),
      },
      ...(input.noTools === true ? { noTools: true } : {}),
      // The shell and her own tools run only in the owner's own DM: a background run is never offered them.
      excludeTools: [
        ...new Set([...(input.excludeTools ?? []), 'shell', 'run_user_tool', 'tools_reload']),
      ],
      // The capability registry's background set, unless the job names its own tools.
      ...((only) => (only ? { onlyTools: only } : {}))(
        input.onlyTools ?? deps.backgroundTools?.(input.audience),
      ),
      ...(input.signal ? { signal: input.signal } : {}),
      ...(deps.onToolCall ? { onToolCall: deps.onToolCall } : {}),
    });
    const t = taint.current();
    return {
      runId: r.runId,
      outcome: r.outcome,
      ...(r.reply ? { reply: r.reply.text } : {}),
      toolCalls: r.toolCalls,
      taint: t.ok ? t.value : input.audience,
    };
  };

  const hoursSince = (iso: string | undefined): number =>
    iso === undefined ? Number.POSITIVE_INFINITY : (clock.nowMs() - Date.parse(iso)) / 3_600_000;

  const people = (): {
    id: PersonId;
    name: string;
    hoursSinceLastMessage: number;
    lastHeardAt?: string;
    busyUntilMs?: number;
  }[] =>
    deps.persons
      .list()
      // Unset means the default (enabled for the owner); reduced people are offered too, the orchestrator caps them.
      .filter((p) => effectiveOutreach(p.settings, p.id, config.owner.person_id) !== 'disabled')
      .map((p) => {
        const lane = deps.dmLaneFor(p.id);
        const heard = lane ? deps.messages.activitySummary(lane).lastUserAt : undefined;
        const busy = activityUntil(deps.memories, p.id, privateTo(p.id), clock.nowMs());
        return {
          id: p.id,
          name: p.displayName,
          hoursSinceLastMessage: hoursSince(lane ? deps.messages.lastActivity(lane) : undefined),
          ...(heard !== undefined ? { lastHeardAt: heard } : {}),
          ...(busy !== undefined ? { busyUntilMs: busy } : {}),
        };
      });

  const openPromises = (): OpenPromise[] =>
    listOpenPromises(
      { memories: deps.memories, persons: deps.persons, states: deps.promiseStates },
      clock.nowMs(),
      config.slowloop.promises.stale_days,
    ).map((p) => ({
      id: p.id,
      content: p.content,
      person: p.person,
      ...(p.status === 'waiting_on_other' ? { waitingOnOther: true } : {}),
      ...(p.dueAt !== null ? { dueAt: p.dueAt } : {}),
      ...(p.heartbeatAt !== null ? { heartbeatAt: p.heartbeatAt } : {}),
    }));

  const compartments = (): Compartment[] => {
    const out: Compartment[] = [{ audience: PUBLIC }];
    for (const p of deps.persons.list()) {
      const lane = deps.dmLaneFor(p.id);
      const active =
        hoursSince(lane ? deps.messages.lastActivity(lane) : undefined) <=
        COMPARTMENT_ACTIVE_DAYS * 24;
      if (p.id === config.owner.person_id || active)
        out.push({ audience: privateTo(p.id), person: { id: p.id, name: p.displayName } });
    }
    return out;
  };

  const today = (): string => {
    const p = zonedParts(clock.now(), tz);
    return `${String(p.year)}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  };

  const sessionsToClose = (): SessionMaterial[] => {
    const out: SessionMaterial[] = [];
    const day = today();
    for (const s of deps.sessions.listOpen()) {
      if (s.day >= day) continue;
      deps.segments.close(s.id, {
        minToSummarize: config.context.segments.min_messages_to_summarize,
      });
      const segs = deps.segments.ofSession(s.id);
      const labels = segs.map((g) => g.visibility).filter((v): v is Visibility => v !== null);
      const first = labels[0];
      if (!first || labels.some((v) => !sameLabel(v, first))) {
        out.push({
          sessionId: s.id,
          channelLabel: deps.laneLabel(s.channel),
          visibility: PUBLIC,
          parts: [],
        });
        continue;
      }
      const summaries = deps.segments.summaries(
        segs.map((g) => g.id),
        first,
      );
      const parts: SessionMaterial['parts'] = [];
      const cutoff = deps.epoch?.()?.startedAt;
      for (const g of segs) {
        const sum = summaries.get(g.id);
        if (sum) parts.push({ kind: 'summary', text: sum.content });
        else {
          const msgs = deps.segments.messagesOf(g.id, first);
          if (msgs.length > 0)
            parts.push({
              kind: 'verbatim',
              text: msgs
                .filter((m) => m.role !== 'yuki' || cutoff === undefined || m.ts >= cutoff)
                .map(
                  (m) =>
                    `${m.role === 'yuki' ? (deps.selfName ?? 'Yuki') : deps.nameOf(m.personId)}: ${m.text}`,
                )
                .join('\n'),
            });
        }
      }
      out.push({
        sessionId: s.id,
        channelLabel: `${deps.laneLabel(s.channel)} ${s.day}`,
        visibility: first,
        parts,
      });
    }
    return out;
  };

  const quietHours = parseQuietHours(config.orchestrator.quiet_hours);
  const initiative = createInitiative({
    bus: deps.bus,
    events: deps.events,
    logger: log,
    notify: deps.notify,
  });

  // A few web-using runs per clock hour (`web_slots_per_hour`), whoever starts them (a thought tick or the heartbeat).
  const webSlot = createWebSlot({
    jobs: deps.jobs,
    clock,
    timezone: tz,
    quietAt: (at) => inQuietHours(quietHours, at, tz),
    perDay: config.mind.research.web_slots_per_day,
    perHour: config.mind.research.web_slots_per_hour,
    logger: log,
  });
  // The scheduler: the thought tick is the one clock that starts her own work, one runner
  // runs it (one job at a time, beside conversations), and the duties (outreach decision,
  // promise steps) are scheduled jobs. Without the mind only the duties run.
  const runner = createRunner({
    clock,
    logger: log,
    notify: deps.notify,
  });
  const pump = (): void => {
    void runner.pump().then((label) => {
      if (label !== undefined) {
        log.info({ job: label }, 'job done');
        // One job done: the next may start.
        pump();
      }
    });
  };
  const SCHED_JOB = 'scheduler';
  const schedState = (): { outreachAt?: string } =>
    (deps.jobs.get(SCHED_JOB)?.state as { outreachAt?: string } | undefined) ?? {};
  const outreachDue = (): boolean => {
    const at = schedState().outreachAt;
    return (
      at === undefined ||
      clock.nowMs() - Date.parse(at) >=
        config.slowloop.duties.outreach_check.min_interval_minutes * 60_000
    );
  };
  // Filled once the heartbeat exists (its run builds the outreach, promise and habit jobs).
  const jobsRef: {
    heartbeat?: { job: (spec: HeartbeatJob, signal?: AbortSignal) => Promise<string> };
  } = {};
  const submitOutreach = (): string | undefined => {
    const hb = jobsRef.heartbeat;
    if (!hb || inQuietHours(quietHours, clock.now(), tz)) return undefined;
    const ok = runner.submit({
      key: 'outreach_check',
      kind: 'outreach_check',
      class: 'deadline',
      ttlMs: 30 * 60_000,
      run: async () => {
        deps.jobs.saveState(SCHED_JOB, { ...schedState(), outreachAt: clock.now().toISOString() });
        return hb.job({ kind: 'outreach' });
      },
    });
    if (ok) pump();
    return ok ? 'outreach check queued' : undefined;
  };
  const submitPromise = (promise: OpenPromise): string | undefined => {
    const hb = jobsRef.heartbeat;
    if (!hb) return undefined;
    const ok = runner.submit({
      key: `promise:${promise.id}`,
      kind: 'promise_step',
      class: 'deadline',
      ttlMs: 2 * 3_600_000,
      describe: {
        text: `a step on your promise "${promise.content.slice(0, 120)}"`,
        visibility: promise.person ? privateTo(promise.person.id) : PUBLIC,
      },
      run: () => hb.job({ kind: 'promise', promise }),
    });
    if (ok) pump();
    return ok ? `promise step ${promise.id} queued` : undefined;
  };
  /** Jobs of the last 48 hours in the job-mix log (a habit's share is counted against them). */
  const recentJobs = (): number =>
    heartbeatLog(deps.jobs.get(HEARTBEAT_JOB)?.state).filter(
      (e) => clock.nowMs() - Date.parse(e.at) < 48 * 3_600_000,
    ).length;
  const duePromise = (): OpenPromise | undefined =>
    pickPromise(
      openPromises(),
      heartbeatLog(deps.jobs.get(HEARTBEAT_JOB)?.state),
      clock.nowMs(),
      config.slowloop.promises,
    );

  // Her habits replace the weighted inner activities (the built-ins start from those weights).
  const habits =
    deps.mind && config.mind.enabled
      ? createHabits({
          mind: deps.mind.store,
          llm: deps.mind.llm,
          config: config.mind.habits,
          startWeights: config.slowloop.heartbeat.activity_weights,
          toolNames: deps.toolNames ?? (() => []),
          clock,
          logger: log,
          notify: deps.notify,
        })
      : undefined;
  const mindLoop =
    deps.mind && config.mind.enabled
      ? createMindLoop({
          ...(habits ? { habits } : {}),
          ...(deps.content && config.content.enabled
            ? {
                contentIdeas: createContentIdeas({
                  content: deps.content.repo,
                  mind: deps.mind.store,
                  config: { ideas_per_day: config.content.ideas_per_day, timezone: tz },
                  clock,
                  notify: deps.notify,
                }),
              }
            : {}),
          ...{
            scheduler: {
              menu: (audience: Audience): MenuItem[] => {
                const items: MenuItem[] = [];
                const due =
                  audience.kind === 'public'
                    ? habits?.pick(
                        PUBLIC,
                        recentJobs(),
                        deps.random ?? Math.random,
                        zonedParts(clock.now(), tz).hour,
                      )
                    : undefined;
                if (due && !runner.has(`habit:${due.id}`))
                  items.push({
                    action: 'habit',
                    id: due.id,
                    text: `your habit "${due.title}"`,
                  });
                const p = duePromise();
                if (p && !runner.has(`promise:${p.id}`))
                  items.push({
                    action: 'promise_step',
                    id: p.id,
                    // A private promise is named only in its own compartment.
                    text:
                      p.person === null || audience.kind === 'private'
                        ? `act on your promise: "${p.content.slice(0, 120)}"`
                        : 'act on one of your open promises',
                  });
                if (outreachDue() && !runner.has('outreach_check'))
                  items.push({
                    action: 'outreach_check',
                    text: 'decide now whether to write to someone',
                  });
                return items;
              },
              choose: (item: MenuItem): string | undefined => {
                if (item.action === 'outreach_check') return submitOutreach();
                if (item.action === 'promise_step') {
                  const p = openPromises().find((x) => x.id === item.id);
                  return p ? submitPromise(p) : undefined;
                }
                const node =
                  item.id !== undefined ? deps.mind?.store.get(item.id, PUBLIC) : undefined;
                const hb = jobsRef.heartbeat;
                if (node?.type !== 'habit' || !hb) return undefined;
                const ok = runner.submit({
                  key: `habit:${node.id}`,
                  kind: 'habit',
                  class: 'inner',
                  ttlMs: 2 * 3_600_000,
                  describe: { text: `your habit "${node.title}"`, visibility: node.visibility },
                  run: () => hb.job({ kind: 'habit', habit: node }),
                });
                if (ok) pump();
                return ok ? `habit ${node.id} queued` : undefined;
              },
              submitWeb: (input: {
                key: string;
                kind: 'research' | 'discovery' | 'project';
                describe?: { text: string; visibility: Visibility };
                run: () => Promise<void>;
                dropped: () => void;
              }): boolean => {
                const ok = runner.submit({
                  key: input.key,
                  kind: input.kind,
                  class: input.kind === 'project' ? 'project' : 'inner',
                  ttlMs: 2 * 3_600_000,
                  ...(input.describe ? { describe: input.describe } : {}),
                  run: async () => {
                    await input.run();
                    return 'done';
                  },
                  onDrop: () => {
                    input.dropped();
                  },
                });
                if (ok) pump();
                else input.dropped();
                return ok;
              },
            },
          },
          config: { timezone: tz, mind: config.mind },
          mind: deps.mind.store,
          memories: deps.memories,
          llm: deps.mind.llm,
          jobs: deps.jobs,
          run,
          webSlot,
          inQuietHours: () => inQuietHours(quietHours, clock.now(), tz),
          foreground: deps.mind.foreground,
          tickSpendToday: deps.mind.tickSpendToday,
          mood: deps.mind.mood,
          conversations: () => {
            const day = today();
            const out: { person: { id: PersonId; name: string }; lastAt: string }[] = [];
            for (const p of deps.persons.list()) {
              const lane = deps.dmLaneFor(p.id);
              const last = lane ? deps.messages.lastActivity(lane) : undefined;
              if (last !== undefined && localDayKey(new Date(last), tz) === day)
                out.push({ person: { id: p.id, name: p.displayName }, lastAt: last });
            }
            return out;
          },
          // The last lines of today's DM, her earlier persona's lines left out.
          gist: (person) => {
            const lane = deps.dmLaneFor(person);
            if (!lane) return '';
            const cutoff = deps.epoch?.()?.startedAt;
            return deps.messages
              .listChannel(lane, privateTo(person), { limit: 16 })
              .filter((m) => m.role !== 'yuki' || cutoff === undefined || m.ts >= cutoff)
              .map(
                (m) =>
                  `${m.role === 'yuki' ? (deps.selfName ?? 'Yuki') : deps.nameOf(m.personId)}: ${m.text.slice(0, 240)}`,
              )
              .join('\n');
          },
          nameOf: (id) => deps.nameOf(id),
          writeToday: (text, audience) => {
            const r = deps.memories.write({ kind: 'today', content: text }, createTaint(audience));
            if (!r.ok) log.warn({ code: r.error.code }, 'research today line not stored');
          },
          notify: deps.notify,
          clock,
          logger: log,
          ...(deps.selfName !== undefined ? { selfName: deps.selfName } : {}),
          ...(deps.epoch ? { epoch: deps.epoch } : {}),
        })
      : undefined;

  const heartbeat = createHeartbeat({
    ...(habits ? { habits } : {}),
    config: {
      timezone: tz,
      heartbeat: config.slowloop.heartbeat,
      promises: config.slowloop.promises,
    },
    jobs: deps.jobs,
    people,
    openPromises,
    markPromiseHeartbeat: (id) => {
      deps.promiseStates.markHeartbeat(id);
    },
    initiative,
    // Threads as the person may see them, still valid, newest first.
    // An activity that just ended comes first ("how was the movie?"); one still running is left out.
    openThreads: (person) => {
      const nowMs = clock.nowMs();
      const threads = deps.memories
        .list(privateTo(person), {
          kinds: ['thread'],
          personId: person,
          statuses: ['open'],
          validAt: clock.now().toISOString(),
          order: 'desc',
          limit: 20,
        })
        .filter((m) => m.endsAt === null || Date.parse(m.endsAt) <= nowMs);
      const ended = threads.filter((m) => m.endsAt !== null);
      return [...ended, ...threads.filter((m) => m.endsAt === null)].map((m) => ({
        id: m.id,
        text:
          m.endsAt !== null
            ? `${m.content} (it ended around ${formatHhMm(new Date(m.endsAt), tz)})`
            : m.content,
      }));
    },
    sharePool: {
      next: (person) => {
        const i = deps.sharePool.nextFor(person);
        return i
          ? { id: i.id, item: i.item, why: i.why, ...(i.url !== null ? { url: i.url } : {}) }
          : undefined;
      },
      markUsed: (id) => {
        deps.sharePool.markUsed(id);
      },
    },
    outreach: config.slowloop.outreach,
    ...(deps.content && config.content.enabled
      ? {
          content: {
            // Only the owner hears about her content hub; each item once (until it waits again).
            offer: (person: PersonId) => {
              const repo = deps.content?.repo;
              if (!repo || person !== config.owner.person_id) return undefined;
              const item = repo
                .list(privateTo(person), {
                  statuses: ['idea', 'review', 'approved', 'failed'],
                  limit: 50,
                })
                .find(
                  (i) =>
                    i.attentionAt !== null &&
                    (i.notifiedAt === null || i.notifiedAt < i.attentionAt) &&
                    repo.isNew(i, person),
                );
              return item ? { id: item.id, title: item.title, status: item.status } : undefined;
            },
            notified: (id: string) => {
              deps.content?.repo.markNotified(id);
            },
          },
        }
      : {}),
    proactive: {
      inQuietHours: () => inQuietHours(quietHours, clock.now(), tz),
      conversationActiveMinutes: config.orchestrator.conversation_active_minutes,
      minGapMinutes: config.orchestrator.proactive_min_gap_minutes,
    },
    run,
    writeToday: (text, audience: Audience) => {
      const w = deps.memories.write({ kind: 'today', content: text }, createTaint(audience));
      if (!w.ok) log.warn({ code: w.error.code }, 'heartbeat today line not stored');
    },
    notify: deps.notify,
    clock,
    random: deps.random ?? Math.random,
    logger: log,
  });
  jobsRef.heartbeat = heartbeat;

  const nightly = createNightly({
    compartments,
    sessionsToClose,
    writeEpisode: (s, content) => {
      const w = deps.memories.write(
        { kind: 'episode', content, title: s.channelLabel },
        createTaint(s.visibility),
      );
      if (!w.ok) return undefined;
      deps.sessions.close(s.sessionId, w.value.id);
      return w.value.id;
    },
    closeSession: (id) => {
      deps.sessions.close(id);
    },
    run,
    // The last 24 hours as recorded (never the model's idea of a day), per compartment.
    dayMaterial: (c) => {
      const since = new Date(clock.nowMs() - 24 * 3_600_000).toISOString();
      const statuses: ('open' | 'done')[] = ['open', 'done'];
      const one = (t: string, max: number): string => t.replace(/\s+/g, ' ').slice(0, max);
      // A private compartment reflects only its own private items; public ones belong to the public run.
      const mine = (v: Visibility): boolean => c.person === undefined || v.kind === 'private';
      // The people first: the day's conversations, one entry each.
      const groups = new Map<string, { segments: string[]; episodes: string[] }>();
      for (const m of deps.memories.list(c.audience, {
        kinds: ['segment', 'episode'],
        statuses,
        createdSince: since,
        order: 'asc',
        limit: 80,
      })) {
        if (!mine(m.visibility)) continue;
        const title = m.title ?? 'a conversation';
        const span = m.kind === 'segment' ? /\s(\d{2}:\d{2}-\d{2}:\d{2})$/.exec(title) : null;
        const conversation = span ? title.slice(0, span.index) : title;
        const g = groups.get(conversation) ?? { segments: [], episodes: [] };
        if (m.kind === 'segment')
          g.segments.push(`${span?.[1] ?? ''} ${one(m.content, 400)}`.trim());
        else g.episodes.push(one(m.content, 600));
        groups.set(conversation, g);
      }
      const people = [...groups].map(([conversation, g]) => ({
        conversation,
        // Segments are the day as it went; an episode only when no segment is left of it.
        lines: g.segments.length > 0 ? g.segments : g.episodes,
      }));
      const own = deps.memories
        .list(c.audience, {
          kinds: ['today', 'journal', 'self'],
          statuses,
          createdSince: since,
          order: 'desc',
          limit: 40,
        })
        .filter((m) => mine(m.visibility))
        .reverse()
        .map((m) => `${m.kind}: ${one(m.content, 300)}`);
      // Open promises of exactly this compartment, with ids for promise_done.
      const promises = deps.memories
        .list(c.audience, { kinds: ['promise'], statuses: ['open'], order: 'asc', limit: 20 })
        .filter((m) => sameLabel(m.visibility, c.audience))
        .map((m) => ({ id: m.id, content: one(m.content, 200) }));
      // The people she talked with in this compartment, with her current page about each.
      const pageOf = (person: { id: PersonId; name: string }) => ({
        person,
        current: pageIn(deps.memories, person.id, c.audience)?.content ?? null,
      });
      if (c.person !== undefined)
        return { people, own, promises, pages: people.length > 0 ? [pageOf(c.person)] : [] };
      const publicSpeakers = deps.persons
        .list()
        .filter((p) => deps.messages.channelsOf(p.id, since).some((ch) => !ch.includes(':dm:')))
        .slice(0, 12)
        .map((p) => pageOf({ id: p.id, name: p.displayName }));
      // The public run learns that private conversations happened: counts only, no names.
      let conversations = 0;
      let withPeople = 0;
      for (const p of deps.persons.list()) {
        const audience = privateTo(p.id);
        const titles = new Set<string>();
        for (const m of deps.memories.list(audience, {
          kinds: ['segment', 'episode'],
          statuses,
          createdSince: since,
          limit: 80,
        })) {
          if (!sameLabel(m.visibility, audience)) continue;
          const title = m.title ?? m.id;
          titles.add(
            m.kind === 'segment' ? title.replace(/\s\d{2}:\d{2}-\d{2}:\d{2}$/, '') : title,
          );
        }
        if (titles.size > 0) {
          conversations += titles.size;
          withPeople++;
        }
      }
      return {
        people,
        own,
        promises,
        pages: people.length > 0 ? publicSpeakers : [],
        ...(conversations > 0 ? { elsewhere: { conversations, people: withPeople } } : {}),
      };
    },
    postReflection: (text, runId) => {
      // Public taint only (checked by the job); content goes to the activity log as written.
      try {
        deps.activityLog.append({
          category: 'nightly',
          type: 'nightly_reflection',
          lane: null,
          runId,
          text: `🌙 ${redactSecrets(text).slice(0, 1500)}`,
          link: null,
        });
      } catch (e) {
        log.warn({ err: toError(e) }, 'nightly reflection not stored');
      }
    },
    notify: deps.notify,
    logger: log,
  });

  const weekly = createWeekly({
    memories: deps.memories,
    mergeMode: config.slowloop.weekly.merge_mode,
    proposals: deps.proposals,
    compartments,
    clock,
    logger: log,
    notify: deps.notify,
  });

  // Short videos are content items now: the loop's content steps work on them (no own trigger).
  const contentWorker =
    deps.content && deps.mind && config.content.enabled
      ? createContentWorker({
          content: deps.content.repo,
          mind: deps.mind.store,
          run,
          checks: deps.content.checks,
          config: { content: config.content },
          formats: deps.content.formats,
          socialMode: deps.content.socialMode,
          ...(deps.content.metricsOf ? { metricsOf: deps.content.metricsOf } : {}),
          clock,
          logger: log,
          notify: deps.notify,
        })
      : undefined;

  // ------------------------------------------------------------ the one loop

  /** A runner job whose end comes back to the loop as a `job_result` stimulus. */
  const submitReported = (
    stimulus: QueuedStimulus,
    job: {
      key: string;
      kind: string;
      class: 'deadline' | 'project' | 'inner';
      describe?: { text: string; visibility: Visibility };
      audience: Audience;
      nodeId?: string;
      run: () => Promise<string>;
    },
  ): boolean => {
    // Set once queued: every end (done, failed, expired, lost in a restart) is one job_result.
    let ended: ((outcome: string, error?: boolean) => void) | undefined;
    const ok = runner.submit({
      key: job.key,
      kind: job.kind,
      class: job.class,
      ttlMs: 2 * 3_600_000,
      ...(job.describe ? { describe: job.describe } : {}),
      run: async () => {
        let outcome = 'failed';
        try {
          outcome = await job.run();
          return outcome;
        } finally {
          ended?.(outcome, outcome === 'failed');
        }
      },
      onDrop: () => {
        ended?.('dropped:expired', true);
      },
    });
    if (ok) {
      ended = trackJob(stimulus, job);
      pump();
    }
    return ok;
  };
  /** Keep a step's job in the loop until it ends (its result comes back as a stimulus). */
  const trackJob = (
    stimulus: QueuedStimulus,
    job: { key: string; kind: string; audience: Audience; nodeId?: string },
  ): ((outcome: string, error?: boolean) => void) =>
    loop?.trackJob({
      key: job.key,
      kind: job.kind,
      audience: job.audience,
      ...(job.nodeId !== undefined ? { nodeId: job.nodeId } : {}),
      depth: stimulus.depth,
    }) ?? (() => undefined);

  /** An outgoing message request (a delivery, a reach-out, a question): the orchestrator's gates decide at send. */
  const publishOutreach = (
    person: PersonId,
    reason: string,
    extra: { outreach?: OutreachMeta; label?: Visibility },
  ): string | undefined => {
    const r = deps.bus.publish(
      deps.events.make({
        kind: 'proactive_request',
        source: 'internal',
        channel: 'internal:mind',
        addressed: false,
        visibility: extra.label ?? privateTo(person),
        meta: {
          person,
          reason,
          origin: 'self',
          initiative: true,
          ...(extra.outreach ? { outreach: extra.outreach } : {}),
        },
      }),
    );
    if (!r.ok) {
      log.warn({ person, code: r.error.code }, 'outreach request not published');
      return undefined;
    }
    return r.value.id;
  };

  const loopDeps = deps.loop;
  const loopMind = loopDeps?.mind;
  const executors: Partial<Record<MindAction['kind'], ActExecutor>> = {};
  if (loopMind) {
    const fail = (code: string) => Promise.resolve({ ok: false as const, code });
    const sent = (eventId: string | undefined) =>
      Promise.resolve(
        eventId === undefined
          ? { ok: false as const, code: 'not_published' }
          : { ok: true as const, code: 'requested', eventId },
      );
    executors.deliver = (a) => {
      if (a.kind !== 'deliver') return fail('wrong_kind');
      const nodes = a.nodeIds.flatMap((id) => {
        const n = loopMind.get(id, privateTo(a.personId));
        return n ? [n] : [];
      });
      if (nodes.length === 0) return fail('unknown_node');
      // The message carries the finished work (as the recipient may see it): in full when it
      // is short; long work is offered in a short line and given when they want it.
      // Something she kept to share (not work they asked for) is said as what it is.
      const kept = nodes.every(keptToShare);
      const body = nodes
        .map((n) =>
          kept && typeof n.data.why === 'string' && n.data.why !== ''
            ? `${n.body}\nWhy them: ${n.data.why}${typeof n.data.url === 'string' && n.data.url !== '' ? `\n${n.data.url}` : ''}`
            : n.body,
        )
        .join('\n\n')
        .slice(0, 4000);
      const offer = !kept && body.length > config.loop.deliver_full_max_chars;
      // Her pictures go with it, each with what it shows (checked by the gate).
      const recipient = privateTo(a.personId);
      const media = (a.media ?? []).flatMap((path) => {
        const m = loopDeps.media?.(path, recipient);
        return m ? [{ path, shows: m.shows }] : [];
      });
      const eventId = publishOutreach(
        a.personId,
        kept
          ? 'something you kept for them: share it'
          : offer
            ? 'you finished something they asked for: tell them it is ready'
            : 'you finished something they asked for: hand it over',
        {
          outreach: {
            kind: 'deliver',
            deliver: {
              ids: nodes.map((n) => n.id),
              title:
                nodes
                  .map((n) => n.title)
                  .join('; ')
                  .slice(0, 300) || 'what you promised them',
              body,
              ...(offer ? { offer: true } : {}),
              ...(kept ? { kept: true } : {}),
              ...(media.length > 0 ? { media } : {}),
            },
          },
        },
      );
      return Promise.resolve(
        eventId === undefined
          ? { ok: false as const, code: 'not_published' }
          : {
              ok: true as const,
              code: offer ? 'offered' : 'requested',
              eventId,
              ...(offer ? { offer: true } : {}),
            },
      );
    };
    executors.reach_out = (a, s) => {
      if (a.kind !== 'reach_out') return fail('wrong_kind');
      // The model's own reason never leaves: code writes what the request says.
      const req = reachOutRequest(a, s.audience, loopMind);
      if (!req.ok) return fail(req.error);
      return sent(publishOutreach(a.personId, req.value.reason, { label: req.value.label }));
    };
    executors.ask_owner = (a) => {
      if (a.kind !== 'ask_owner') return fail('wrong_kind');
      const owner = config.owner.person_id;
      const ask = loopMind.get(a.askId, privateTo(owner));
      if (!ask) return fail('unknown_node');
      const why = typeof ask.data.why === 'string' ? ask.data.why : '';
      return sent(
        publishOutreach(owner, 'a question only they can answer: ask it', {
          outreach: {
            kind: 'ask',
            ask: {
              id: ask.id,
              question: (ask.body || ask.title).slice(0, 1000),
              why: why.slice(0, 500),
            },
          },
        }),
      );
    };
    executors.research = (a, s) => {
      if (a.kind !== 'research' || !mindLoop) return fail('no_mind_loop');
      // Its end (done, failed, expired) comes back to the loop as a job_result.
      let ended: ((outcome: string, error?: boolean) => void) | undefined;
      const code = mindLoop.startWork({ kind: 'research', nodeId: a.nodeId }, s.audience, (o) => {
        ended?.(o, o !== 'done');
      });
      if (code === 'queued' || code === 'started')
        ended = trackJob(s, {
          key: `web:${a.nodeId}`,
          kind: 'research',
          audience: s.audience,
          nodeId: a.nodeId,
        });
      return code === 'queued' || code === 'started'
        ? Promise.resolve({ ok: true, code })
        : fail(code);
    };
    executors.project_step = (a, s) => {
      if (a.kind !== 'project_step' || !mindLoop) return fail('no_mind_loop');
      // Its end (done, failed, expired) comes back to the loop as a job_result.
      let ended: ((outcome: string, error?: boolean) => void) | undefined;
      const code = mindLoop.startWork({ kind: 'project', nodeId: a.nodeId }, s.audience, (o) => {
        ended?.(o, o !== 'done');
      });
      if (code === 'queued' || code === 'started')
        ended = trackJob(s, {
          key: `project:${a.nodeId}`,
          kind: 'project',
          audience: s.audience,
          nodeId: a.nodeId,
        });
      return code === 'queued' || code === 'started'
        ? Promise.resolve({ ok: true, code })
        : fail(code);
    };
    executors.content_step = (a, s) => {
      if (a.kind !== 'content_step' || !contentWorker) return fail('no_content_worker');
      // A post on X she wants to answer: first it becomes a reply item, then it is drafted.
      const target = loopMind.get(a.nodeId, PUBLIC);
      if (target?.type === 'episode') {
        if (!deps.xReply) return fail('x_not_read');
        const r = deps.xReply(target.id);
        if (!r.ok) return fail(r.code);
      }
      const ok = submitReported(s, {
        key: 'content',
        kind: 'content',
        class: 'project',
        describe: { text: 'write one of your posts', visibility: PUBLIC },
        audience: PUBLIC,
        nodeId: a.nodeId,
        run: () => contentWorker.step(),
      });
      return ok ? Promise.resolve({ ok: true, code: 'queued' }) : fail('already_queued');
    };
    executors.habit = (a, s) => {
      if (a.kind !== 'habit') return fail('wrong_kind');
      const node = deps.mind?.store.get(a.nodeId, PUBLIC);
      if (node?.type !== 'habit') return fail('unknown_node');
      const ok = submitReported(s, {
        key: `habit:${node.id}`,
        kind: 'habit',
        class: 'inner',
        describe: { text: `your habit "${node.title}"`, visibility: node.visibility },
        audience: node.visibility,
        nodeId: node.id,
        run: () => heartbeat.job({ kind: 'habit', habit: node }),
      });
      return ok ? Promise.resolve({ ok: true, code: 'queued' }) : fail('already_queued');
    };
    executors.commitment_step = (a, s) => {
      if (a.kind !== 'commitment_step') return fail('wrong_kind');
      // Any commitment of her mind: written by a conversation, its digest, or mirrored from an older promise.
      const node = loopMind.get(a.nodeId, s.audience);
      if (node?.type !== 'commitment') return fail('unknown_node');
      if (!['open', 'in_progress', 'waiting'].includes(node.status)) return fail('not_open');
      // The run reads and writes as the commitment's own compartment.
      const audience = node.visibility;
      const legacy =
        node.legacyRef?.startsWith('memories:') === true ? node.legacyRef.slice(9) : undefined;
      const person =
        node.personId !== null
          ? { id: node.personId, name: deps.nameOf(node.personId) }
          : undefined;
      const ok = submitReported(s, {
        key: `commitment:${node.id}`,
        kind: 'commitment_step',
        class: 'deadline',
        describe: {
          text: `working on your promise "${node.title.slice(0, 120)}"`,
          visibility: audience,
        },
        audience,
        nodeId: node.id,
        run: async () => {
          if (node.status === 'open') {
            const t = loopMind.transition(
              node.id,
              'in_progress',
              { reason: 'a background step works on it' },
              createTaint(audience),
            );
            if (!t.ok) log.warn({ code: t.error.code, node: node.id }, 'commitment not moved on');
          }
          return heartbeat.job({
            kind: 'commitment',
            commitment: {
              id: node.id,
              what: (node.body || node.title).slice(0, 1000),
              ...(node.dueAt ? { due: relativeTime(node.dueAt, clock.nowMs(), tz) } : {}),
              audience,
              ...(person ? { person } : {}),
              ...(legacy !== undefined ? { legacyPromiseId: legacy } : {}),
            },
          });
        },
      });
      return ok ? Promise.resolve({ ok: true, code: 'queued' }) : fail('already_queued');
    };
    const make = (kind: 'draw' | 'write') => (a: MindAction, s: QueuedStimulus) => {
      if (a.kind !== kind) return fail('wrong_kind');
      const ok = submitReported(s, {
        key: `${kind}:${a.nodeId ?? deps.loop?.ids() ?? kind}`,
        kind,
        class: 'inner',
        describe: {
          text: kind === 'draw' ? 'drawing something' : 'writing something',
          visibility: s.audience,
        },
        audience: s.audience,
        ...(a.nodeId !== undefined ? { nodeId: a.nodeId } : {}),
        run: async () => {
          const r = await run({
            job: kind,
            audience: s.audience,
            origin: 'mind',
            instruction:
              kind === 'draw'
                ? `Make an image of your own, if a tool for it is offered to you: ${a.brief}`
                : s.audience.kind === 'public'
                  ? `Write this in your notes (notes_write): ${a.brief}`
                  : // Notes are public: a private moment keeps its writing in the journal.
                    `Write this in your journal (journal_write): ${a.brief}`,
          });
          // The step that reads this result learns which picture was made, so it can be
          // handed over with something (the path) and said truthfully (what it shows).
          const pictures =
            kind === 'draw' ? (loopDeps.picturesOfRun?.(r.runId, s.audience) ?? []) : [];
          return pictures.length > 0
            ? `${r.outcome}; ${pictures
                .slice(0, 2)
                .map((p) => `picture ${p.path} shows: ${(p.shows ?? 'unknown').slice(0, 60)}`)
                .join('; ')}`
            : r.outcome;
        },
      });
      return ok ? Promise.resolve({ ok: true as const, code: 'queued' }) : fail('already_queued');
    };
    executors.draw = make('draw');
    executors.write = make('write');
  }
  const loop: CognitiveLoop | undefined =
    loopDeps && loopMind && deps.mind
      ? createCognitiveLoop({
          config: config.loop,
          ownerId: config.owner.person_id,
          mind: loopMind,
          step: createMindStep({
            llm: deps.mind.llm,
            mind: loopMind,
            k: config.loop.working_set_k,
            timezone: tz,
            ...(deps.selfName !== undefined ? { selfName: deps.selfName } : {}),
            nameOf: (id) => deps.nameOf(id),
            wakeRange: { min: config.loop.wake_min_minutes, max: config.loop.wake_max_minutes },
          }),
          digest: createTurnDigest({
            llm: deps.mind.llm,
            mind: loopMind,
            clock,
            defaultHours: config.loop.situation_default_hours,
            timezone: tz,
            material: loopDeps.material,
            logger: log.child({ module: 'digest' }),
            ...(deps.selfName !== undefined ? { selfName: deps.selfName } : {}),
          }),
          ...(loopDeps.perceive ? { perceive: loopDeps.perceive } : {}),
          storage: deps.jobs,
          gates: {
            quietUntil: (nowMs) => {
              const at = new Date(nowMs);
              return inQuietHours(quietHours, at, tz)
                ? nextQuietEnd(quietHours, at, tz).getTime()
                : undefined;
            },
            busyUntil: (person, nowMs) =>
              activityUntil(deps.memories, person, privateTo(person), nowMs),
            conversationUntil: loopDeps.conversationUntil,
            outreachAllowed: (person) =>
              effectiveOutreach(
                deps.persons.get(person)?.settings,
                person,
                config.owner.person_id,
              ) !== 'disabled',
            budgetStopped: loopDeps.budgetStopped,
            ...(loopDeps.media !== undefined ? { media: loopDeps.media } : {}),
            webNextMs: () => {
              if (!mindLoop) return undefined;
              const st = webSlot.status();
              if (st.free || st.reason === 'off') return undefined;
              return st.nextAt !== null ? Date.parse(st.nextAt) : Number.POSITIVE_INFINITY;
            },
            quietMode: () => deps.mode() === 'quiet',
          },
          dayKey: (ms) => localDayKey(new Date(ms), tz),
          // `!pause slow` in the owner's DM, or a (timed) pause or quiet from the admin.
          initiative: (nowMs) => {
            const st = readInitiative(deps.jobs, nowMs);
            return {
              paused: isPaused || st.paused,
              quiet: st.quiet,
              untilMs: isPaused ? null : st.untilMs,
            };
          },
          // A deadline let go after its retries: the commitment shows in the owner's attention list.
          onGiveUp: (g) => {
            if (g.nodeId === undefined) return;
            const n = loopMind.get(g.nodeId, g.audience);
            if (n?.type !== 'commitment') return;
            const r = deps.mind?.store.updateNode(
              n.id,
              { data: { ...n.data, gaveUpAt: clock.now().toISOString(), gaveUpCode: g.code } },
              g.audience,
              createTaint(n.visibility),
              { event: 'gave_up' },
            );
            if (r && !r.ok) log.warn({ code: r.error.code, node: n.id }, 'give-up not marked');
          },
          executors,
          ...(loopDeps.recordStep ? { recordStep: loopDeps.recordStep } : {}),
          clock,
          ids: loopDeps.ids,
          logger: log.child({ module: 'loop' }),
          notify: deps.notify,
        })
      : undefined;

  const scheduler = createScheduler({
    jobs: [
      {
        name: 'nightly',
        cron: config.slowloop.nightly.cron,
        missed: 'catch_up_12h',
        run: async () => {
          // Expired share pool items go at night.
          const purged = deps.sharePool.purgeExpired();
          if (purged > 0) log.info({ purged }, 'expired share pool items removed');
          // Situations whose time is over end or close (the loop does it too, before its steps).
          if (loopMind) {
            const exp = loopMind.expireSituations(clock.nowMs(), {
              staleHours: config.loop.situation_stale_hours,
            });
            if (exp.ended.length + exp.closed.length > 0)
              log.info(
                { ended: exp.ended.length, closed: exp.closed.length },
                'situations expired',
              );
          }
          // The daily upkeep of her inner life (itch decay, old thoughts, opinion cascades).
          if (mindLoop)
            await mindLoop.maintain().catch((e: unknown) => {
              log.warn({ err: toError(e) }, 'mind upkeep failed');
            });
          const out = await nightly.run();
          // The day is closed: the loop gets one stimulus to look back and plan.
          loop?.enqueue({
            key: 'day_closed',
            kind: 'day_closed',
            priority: 2,
            dueAt: clock.now().toISOString(),
            audience: privateTo(config.owner.person_id),
            payload: { nightly: out },
          });
          return out;
        },
      },
      {
        name: 'weekly',
        cron: config.slowloop.weekly.cron,
        missed: 'catch_up_12h',
        run: weekly.run,
      },
      ...(deps.extraJobs ?? []),
    ],
    repo: deps.jobs,
    clock,
    timezone: tz,
    logger: log,
    notify: deps.notify,
  });
  let isPaused = false;
  // The checks of a written post are code, not her choice, and a revision finishes work already
  // chosen (failed checks, or the owner asked for changes): an item waiting for either moves on
  // within a minute, whatever her loop is doing (paused background work waits).
  const CHECK_EVERY_MS = 60_000;
  let checkTimer: ReturnType<typeof clock.setTimeout> | undefined;
  const checkContent = (): void => {
    checkTimer = clock.setTimeout(checkContent, CHECK_EVERY_MS);
    const worker = contentWorker;
    if (isPaused || !worker?.followUpsWaiting()) return;
    const ok = runner.submit({
      key: 'content_check',
      kind: 'content',
      class: 'project',
      ttlMs: 10 * 60_000,
      run: () => worker.step({ followUpsOnly: true }),
    });
    if (ok) pump();
  };
  return {
    ...scheduler,
    async start() {
      // Web runs a previous process left running were interrupted: they use up nothing.
      mindLoop?.recover();
      habits?.seed();
      await scheduler.start();
      loop?.start();
      if (contentWorker) checkTimer = clock.setTimeout(checkContent, CHECK_EVERY_MS);
    },
    stop() {
      loop?.stop();
      scheduler.stop();
      if (checkTimer !== undefined) clock.clearTimeout(checkTimer);
      checkTimer = undefined;
    },
    loop,
    webSlot: () => (mindLoop ? webSlot.status() : null),
    spark: (input) => mindLoop?.spark(input),
    busy: () => runner.busy(),
    queue: () => runner.status(),
    habits,
    pause() {
      isPaused = true;
      scheduler.setPaused(true);
    },
    resume() {
      isPaused = false;
      scheduler.setPaused(false);
    },
    paused: () => isPaused,
    setPaused(p) {
      isPaused = p;
      scheduler.setPaused(p);
    },
  };
}
