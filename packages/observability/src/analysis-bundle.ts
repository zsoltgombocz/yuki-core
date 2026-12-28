import { err, localDayKey, ok, type Config, type Result } from '@yuki/kernel';
import type { TraceStore } from '@yuki/memory';
import { replySimilarity } from '@yuki/outputs';
import { CONTRACT_VERSION } from './contracts.js';
import { resolveDayRange, type ExportError, type ExportLimits } from './export.js';
import { mindExposures, mindImpact } from './mind-impact.js';
import { mindGraph } from './mind-queries.js';
import { label, parse, record, type EventRow } from './mind-rows.js';
import { mindStepsBetween } from './mind-steps.js';
import { redactForgottenStates } from './forgotten-states.js';
import { laneTitle, readCapabilities, readMindNodes, statesOfRuns } from './mind2-queries.js';
import type { AnalysisBundle, AnalysisKpis, StateBlockRecord } from './mind2-contracts.js';
import { anonymizeJsonText } from './anonymize.js';
import { promptsOfRuns } from './analysis-prompts.js';
import type { QueryContext } from './queries.js';

/** What the analysis bundle reads. */
export type AnalysisBundleSources = {
  query: QueryContext;
  /** Run traces, for the State blocks as sent; absent: no State blocks. */
  traces?: Pick<TraceStore, 'read'>;
  /** Extra settings (numbers, switches, model ids); never secrets. */
  settings?: Record<string, number | boolean | string | null>;
};

/** Range and options of one bundle. */
export type AnalysisBundleRequest = { from: string; to: string; anonymize: boolean };

/** Settings written into a bundle: numbers, switches and the timezone; never secrets. */
export function bundleSettingsOf(
  config: Pick<Config, 'llm' | 'timezone'>,
): Record<string, number | boolean | string | null> {
  return {
    'llm.budget.daily_usd': config.llm.budget.daily_usd,
    'llm.budget.inner_life_share': config.llm.budget.inner_life_share,
    'llm.request_timeout_ms': config.llm.request_timeout_ms,
    timezone: config.timezone,
  };
}

/** The file name of a bundle download. */
export function analysisBundleFileName(req: AnalysisBundleRequest): string {
  return `yuki-analysis-${req.from}_${req.to}${req.anonymize ? '-anon' : ''}.json.gz`;
}

/** The README at the top of every bundle: written for an AI reader. */
export const ANALYSIS_README: readonly string[] = [
  'This is one analysis bundle of Yuki, an autonomous AI persona built around one mind (a graph of nodes) and one loop. Read this README first.',
  'Times are ISO 8601 UTC; days ("day", "from", "to") are local days in `timezone`. Every item carries `visibility`: public, or private to a list of people. Private items are the owner\'s data; do not quote them outside this analysis.',
  'If `anonymized` is true, person ids are `anon:pN` (`pN` inside lanes), names `Person-N` (the same N is the same person in every section) and other Discord ids `idN`.',
  'Sections:',
  '- settings: the configuration numbers and switches that explain behaviour (no secrets).',
  '- mind.atStart / mind.atEnd: every node of her mind just before `from` and at the end of `to` (or now). Node fields: type (commitment, deliverable, situation, fact, impression, curiosity, ask, result, capability, gap, episode, person, content, spark, opinion, project, habit, note), status, phase (active/waiting/done/closed), score, activation, dueAt, endsAt, deliveredAt, groundId (what a curiosity grew from), people with their role. In atStart, title/status/score are as they were then; the other fields are their current values.',
  '- steps: every step of the loop, oldest first: the stimulus (kind, key, priority, node, person), the working set she was shown (node ids with scores, and what was left out), the actions she chose and for each whether code accepted it (`accepted`), why not (`reason`, a code) and what happened (`outcome`), with the run id and cost.',
  '- stateBlocks: the State block (her digest of what is live) exactly as a model saw it with a run: text, tokens, the node ids with section and rank score, and what was left out.',
  '- prompts: for every chat and proactive run with a trace, the prompt exactly as the model got it (its first call): `systems` keeps each cached system core once (by `systemId`); each item has the model, the input tokens the provider counted, the estimated context tokens per layer, the tools offered, and `messages` in order (the system parts after the core, then the conversation and the turn; long texts cut). A prompt whose State named something since forgotten is redacted.',
  '- conversations: every message of the range per lane, oldest first: role (user or yuki), person, text, mood (her mood tag) and run id (the run that wrote or answered it).',
  '- commitments: commitments and deliverables with their lifecycle (history of status changes) and `latencyMinutes` = deliveredAt − createdAt.',
  '- capabilities: per tool the calls, ok, failed, crashes (the tool threw), unknown (she called a tool that does not exist) and invalidArguments; her capability nodes with ok/fail counts; gaps (things she could not do).',
  '- asks: questions she asked the owner or a person, with when they were answered.',
  '- costs: model spend of the range by run kind and by model.',
  '- kpis: computed by code from the sections above:',
  '  - days[]: per local day steps, rejectedActions (actions code refused), crowdedOut and dropped (mind nodes dropped, and how many of them for being crowded out), messages, costUsd.',
  '  - deliverableLatency: over commitments created in the range: how many, how many delivered, median and 90th percentile of latencyMinutes, and how many were never delivered by the end.',
  '  - groundedCuriosity: curiosities created in the range, how many had a groundId, and the share.',
  "  - stateHitRate: for each user message answered with a State block, the person's open commitments the message asks about (2+ shared words of 4+ letters with the commitment title, or a title similarity of 0.5+); a hit when that commitment was in the State block. rate = hits / asked.",
  '  - replyStateSimilarity: per reply sent with a State block, the character-bigram Dice similarity of the reply to the State text (0–1); median and mean.',
  '  - mindImpact: from the recorded exposures, how many replies carried a thought or a finding, and the median embedding similarity of the reply to it.',
  '  - actions: total, accepted, rejected, and offMenu (refused as not on her menu: reason off_menu or unknown_action).',
  '  - toolCalls, toolFailures, toolCrashes; invalidResponses (model calls whose answer could not be used); stepsPerDay and costPerDayUsd (averages over the days of the range).',
  'Healthy signs: offMenu 0, toolCrashes 0, deliverables delivered with low latency and few never delivered, a high stateHitRate, a grounded share near 1, steady steps per day within budget.',
];

const round = (n: number, d = 3): number => Math.round(n * 10 ** d) / 10 ** d;
const median = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return round(s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2);
};
const quantile = (xs: readonly number[], q: number): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? 0);
};

const DELIVERED = new Set(['delivered', 'acknowledged']);
const CLOSED = new Set([
  'closed',
  'dropped',
  'merged',
  'expired',
  'acknowledged',
  'wontfix',
  'resolved',
]);
const OFF_MENU = new Set(['off_menu', 'unknown_action', 'not_on_menu']);
const STOP = new Set([
  'that',
  'this',
  'with',
  'what',
  'have',
  'from',
  'your',
  'about',
  'when',
  'will',
  'were',
  'they',
  'there',
  'would',
  'could',
  'should',
  'just',
  'like',
]);

const words = (s: string): Set<string> =>
  new Set(
    s
      .normalize('NFKC')
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 4 && !STOP.has(w)),
  );

/** Whether a message asks about a commitment (by its title). */
export function asksAbout(message: string, title: string): boolean {
  const m = words(message);
  let shared = 0;
  for (const w of words(title)) if (m.has(w)) shared++;
  return shared >= 2 || replySimilarity(message, title) >= 0.5;
}

type MessageRow = {
  id: string;
  ts: string;
  role: 'user' | 'yuki';
  person_id: string | null;
  channel: string;
  text: string;
  mood: string | null;
  run_id: string | null;
  visibility_json: string;
};

/**
 * Build the AI-analysis bundle of a local-day range as JSON text: a README for an AI reader,
 * settings and versions, the mind at the start and the end, every step, the State blocks as
 * sent, the conversations, commitment and deliverable lifecycles, capability outcomes and
 * gaps, asks, costs, and KPIs computed by code. Owner-only: private items keep their labels.
 * With `anonymize`, person ids, names and Discord ids become stable placeholders. The same
 * function serves `GET /api/v1/export/analysis` and `yukictl export analysis`.
 */
export function buildAnalysisBundle(
  src: AnalysisBundleSources,
  req: AnalysisBundleRequest,
  limits: ExportLimits,
  now: Date,
): Result<string, ExportError> {
  const tz = src.query.timezone;
  const db = src.query.db;
  const range = resolveDayRange(req, tz, limits.maxDays);
  if (!range.ok) return range;
  const { since, until, days } = range.value;
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  const endMs = Math.min(untilMs, now.getTime());
  const dayOf = (ts: string): string => localDayKey(new Date(ts), tz);

  // The mind at the start and the end, with the store's newer fields from the current rows.
  const current = new Map(readMindNodes(db, {}, 100_000).map((n) => [n.id, n]));
  const snapshot = (to: string | undefined, at: string): AnalysisBundle['mind']['atStart'] => {
    const g = mindGraph(db, { ...(to !== undefined ? { to } : {}), nowIso: now.toISOString() });
    return {
      at,
      nodes: g.nodes
        .map((n) => {
          const c = current.get(n.id);
          return {
            id: n.id,
            type: n.type,
            title: n.title,
            status: n.status,
            phase: c?.phase ?? null,
            score: n.score,
            activation: c?.activation ?? null,
            dueAt: c?.dueAt ?? null,
            endsAt: c?.endsAt ?? null,
            deliveredAt: c?.deliveredAt ?? null,
            groundId: c?.groundId ?? null,
            people:
              c?.people ?? (n.personId !== null ? [{ personId: n.personId, role: 'about' }] : []),
            createdAt: n.createdAt,
            updatedAt: n.updatedAt,
            visibility: n.visibility,
            body: n.body,
            data: n.data,
          };
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1)),
      edges: g.edges
        .map((e) => ({ from: e.from, to: e.to, kind: e.kind, visibility: e.visibility }))
        .sort((a, b) => (a.from + a.to + a.kind < b.from + b.to + b.kind ? -1 : 1)),
    };
  };
  const reachesNow = untilMs > now.getTime();
  const atStart = snapshot(new Date(sinceMs - 1).toISOString(), since);
  const atEnd = reachesNow
    ? snapshot(undefined, now.toISOString())
    : snapshot(new Date(untilMs - 1).toISOString(), until);

  const steps = mindStepsBetween(db, sinceMs, untilMs);

  // Runs of the range and their State blocks.
  const runs = db
    .prepare<
      [string, string],
      {
        id: string;
        kind: string;
        lane: string | null;
        person_id: string | null;
        started_at: string;
        taint_json: string;
      }
    >(
      'SELECT id, kind, lane, person_id, started_at, taint_json FROM runs WHERE started_at >= ? AND started_at < ? ORDER BY started_at, id',
    )
    .all(since, until);
  const stateBlocks: StateBlockRecord[] = src.traces
    ? redactForgottenStates(db, statesOfRuns(runs, src.traces, src.query.laneName))
    : [];
  const prompts = src.traces
    ? promptsOfRuns(db, runs, src.traces, src.query.laneName)
    : { systems: {}, items: [] };

  // Conversations.
  const messages = db
    .prepare<[string, string], MessageRow>(
      'SELECT id, ts, role, person_id, channel, text, mood, run_id, visibility_json FROM messages WHERE ts >= ? AND ts < ? ORDER BY ts, rowid',
    )
    .all(since, until);
  const byLane = new Map<string, MessageRow[]>();
  for (const m of messages) byLane.set(m.channel, [...(byLane.get(m.channel) ?? []), m]);
  const conversations: AnalysisBundle['conversations'] = [...byLane.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([lane, ms]) => ({
      lane,
      laneName: laneTitle(src.query.laneName, lane),
      kind: lane.includes(':dm:')
        ? 'dm'
        : lane.includes(':ch:')
          ? 'channel'
          : lane.startsWith('web:talk:')
            ? 'talk'
            : 'other',
      messages: ms.map((m) => ({
        id: m.id,
        ts: new Date(m.ts).toISOString(),
        role: m.role,
        personId: m.person_id,
        text: m.text,
        mood: m.mood,
        runId: m.run_id,
        visibility: label(m.visibility_json),
      })),
    }));

  // Lifecycles from the event log.
  const events = db
    .prepare<[number], EventRow>('SELECT * FROM mind_events WHERE ts_ms < ? ORDER BY ts_ms, id')
    .all(untilMs);
  const eventsOf = new Map<string, EventRow[]>();
  for (const e of events)
    if (e.node_id !== null) eventsOf.set(e.node_id, [...(eventsOf.get(e.node_id) ?? []), e]);
  const firstStatus = (id: string, wanted: (s: string) => boolean): string | null => {
    for (const e of eventsOf.get(id) ?? []) {
      const s = parse(record, e.data_json, {}).status;
      if (typeof s === 'string' && wanted(s)) return new Date(e.ts).toISOString();
    }
    return null;
  };
  const inScope = (n: { id: string; createdAt: string; status: string }): boolean => {
    const created = Date.parse(n.createdAt);
    if (created >= untilMs) return false;
    if (created >= sinceMs) return true;
    if ((eventsOf.get(n.id) ?? []).some((e) => Date.parse(e.ts) >= sinceMs)) return true;
    return !CLOSED.has(n.status) && !DELIVERED.has(n.status);
  };
  const lifecycleNodes = [...current.values()].filter(
    (n) => (n.type === 'commitment' || n.type === 'deliverable') && inScope(n),
  );
  const commitments: AnalysisBundle['commitments'] = lifecycleNodes
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1))
    .map((n) => {
      const deliveredAt = n.deliveredAt ?? firstStatus(n.id, (s) => DELIVERED.has(s));
      const deliveredMs = deliveredAt !== null ? Date.parse(deliveredAt) : NaN;
      const delivered = !Number.isNaN(deliveredMs) && deliveredMs < untilMs;
      return {
        id: n.id,
        type: n.type,
        title: n.title,
        status: n.status,
        personIds: [...new Set(n.people.map((p) => p.personId))],
        createdAt: n.createdAt,
        dueAt: n.dueAt,
        fulfilledAt: firstStatus(n.id, (s) => s === 'fulfilled' || s === 'ready'),
        deliveredAt: delivered ? deliveredAt : null,
        closedAt: firstStatus(n.id, (s) => CLOSED.has(s)),
        latencyMinutes: delivered
          ? round((deliveredMs - Date.parse(n.createdAt)) / 60_000, 1)
          : null,
        history: (eventsOf.get(n.id) ?? []).map((e) => {
          const d = parse(record, e.data_json, {});
          return {
            ts: new Date(e.ts).toISOString(),
            type: e.type,
            status: typeof d.status === 'string' ? d.status : null,
            reason: typeof d.reason === 'string' ? d.reason : null,
            runId: e.run_id,
          };
        }),
        visibility: n.visibility,
      };
    });

  const asks: AnalysisBundle['asks'] = [...current.values()]
    .filter((n) => n.type === 'ask' && inScope(n))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1))
    .map((n) => ({
      id: n.id,
      title: n.title,
      status: n.status,
      personIds: [...new Set(n.people.map((p) => p.personId))],
      createdAt: n.createdAt,
      answeredAt: firstStatus(n.id, (s) => s === 'answered'),
      visibility: n.visibility,
    }));

  // Tools.
  const tools = db
    .prepare<
      [string, string],
      { tool: string; calls: number; ok: number; crashes: number; unknown: number; invalid: number }
    >(
      `SELECT tool, count(*) AS calls, sum(ok) AS ok,
         sum(CASE WHEN ok = 0 AND result_summary LIKE 'tool_failed:%' THEN 1 ELSE 0 END) AS crashes,
         sum(CASE WHEN ok = 0 AND result_summary LIKE 'unknown_tool:%' THEN 1 ELSE 0 END) AS unknown,
         sum(CASE WHEN ok = 0 AND result_summary LIKE 'invalid_arguments:%' THEN 1 ELSE 0 END) AS invalid
       FROM tool_calls WHERE ts >= ? AND ts < ? GROUP BY tool ORDER BY tool`,
    )
    .all(since, until)
    .map((t) => ({
      tool: t.tool,
      calls: t.calls,
      ok: t.ok,
      failed: t.calls - t.ok,
      crashes: t.crashes,
      unknown: t.unknown,
      invalidArguments: t.invalid,
    }));
  const caps = readCapabilities(db, undefined);

  // Costs.
  const calls = db
    .prepare<
      [number, number],
      {
        ts: string;
        model: string;
        kind: string;
        cost_usd: number;
        input_tokens: number;
        output_tokens: number;
        outcome: string;
        error: string | null;
      }
    >(
      `SELECT c.ts, c.model, COALESCE(r.kind, c.purpose) AS kind, c.cost_usd, c.input_tokens, c.output_tokens, c.outcome, c.error
       FROM llm_calls c LEFT JOIN runs r ON r.id = c.run_id WHERE c.ts_ms >= ? AND c.ts_ms < ?`,
    )
    .all(sinceMs, untilMs);
  const byKind = new Map<string, { calls: number; costUsd: number }>();
  const byModel = new Map<
    string,
    { calls: number; inputTokens: number; outputTokens: number; costUsd: number }
  >();
  for (const c of calls) {
    const k = byKind.get(c.kind) ?? { calls: 0, costUsd: 0 };
    k.calls++;
    k.costUsd += c.cost_usd;
    byKind.set(c.kind, k);
    const m = byModel.get(c.model) ?? { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    m.calls++;
    m.inputTokens += c.input_tokens;
    m.outputTokens += c.output_tokens;
    m.costUsd += c.cost_usd;
    byModel.set(c.model, m);
  }
  const totalUsd = round(
    calls.reduce((a, c) => a + c.cost_usd, 0),
    6,
  );
  const costs: AnalysisBundle['costs'] = {
    totalUsd,
    byKind: [...byKind.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([kind, v]) => ({ kind, calls: v.calls, costUsd: round(v.costUsd, 6) })),
    byModel: [...byModel.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([model, v]) => ({ model, ...v, costUsd: round(v.costUsd, 6) })),
  };

  // KPIs.
  const kDays = new Map(
    days.map((d) => [
      d.day,
      {
        day: d.day,
        steps: 0,
        rejectedActions: 0,
        crowdedOut: 0,
        dropped: 0,
        messages: 0,
        costUsd: 0,
      },
    ]),
  );
  for (const s of steps) {
    const d = kDays.get(dayOf(s.at));
    if (!d) continue;
    d.steps++;
    d.rejectedActions += s.actions.filter((a) => !a.accepted).length;
  }
  for (const e of events) {
    if (Date.parse(e.ts) < sinceMs) continue;
    const data = parse(record, e.data_json, {});
    if (data.status !== 'dropped') continue;
    const d = kDays.get(dayOf(e.ts));
    if (!d) continue;
    d.dropped++;
    if (data.reason === 'crowded_out') d.crowdedOut++;
  }
  for (const m of messages) {
    const d = kDays.get(dayOf(m.ts));
    if (d) d.messages++;
  }
  for (const c of calls) {
    const d = kDays.get(dayOf(c.ts));
    if (d) d.costUsd += c.cost_usd;
  }
  const dayList = [...kDays.values()].map((d) => ({ ...d, costUsd: round(d.costUsd, 6) }));

  const createdInRange = (n: { createdAt: string }): boolean => {
    const t = Date.parse(n.createdAt);
    return t >= sinceMs && t < untilMs;
  };
  const rangeCommitments = commitments.filter((c) => c.type === 'commitment' && createdInRange(c));
  const latencies = rangeCommitments.flatMap((c) =>
    c.latencyMinutes !== null ? [c.latencyMinutes] : [],
  );
  const curiosities = [...current.values()].filter(
    (n) => n.type === 'curiosity' && createdInRange(n),
  );
  const grounded = curiosities.filter((n) => n.groundId !== null).length;

  // State hit rate and reply↔State similarity.
  const userBefore = db.prepare<
    [string, string, string],
    { text: string; person_id: string | null }
  >(
    "SELECT text, person_id FROM messages WHERE channel = ? AND role = 'user' AND ts <= ? AND ts >= ? ORDER BY ts DESC, rowid DESC LIMIT 1",
  );
  const replyOf = db.prepare<[string], { text: string }>(
    "SELECT text FROM messages WHERE run_id = ? AND role = 'yuki' ORDER BY ts, rowid LIMIT 1",
  );
  let asked = 0;
  let hits = 0;
  const sims: number[] = [];
  const commitmentNodes = [...current.values()].filter((n) => n.type === 'commitment');
  for (const s of stateBlocks) {
    const reply = replyOf.get(s.runId);
    if (reply && reply.text.trim() !== '') sims.push(replySimilarity(reply.text, s.text));
    if (s.lane === null) continue;
    const atMs = Date.parse(s.at);
    const msg = userBefore.get(s.lane, s.at, new Date(atMs - 10 * 60_000).toISOString());
    const person = s.personId ?? msg?.person_id ?? null;
    if (!msg || person === null) continue;
    const shown = new Set(s.items.map((i) => i.id));
    for (const c of commitmentNodes) {
      if (!c.people.some((p) => p.personId === person)) continue;
      if (Date.parse(c.createdAt) > atMs) continue;
      const closed = firstStatus(c.id, (st) => CLOSED.has(st) || DELIVERED.has(st));
      if (closed !== null && Date.parse(closed) <= atMs) continue;
      if (!asksAbout(msg.text, c.title)) continue;
      asked++;
      if (shown.has(c.id)) hits++;
    }
  }
  const impact = mindImpact(db, mindExposures(db, src.query.laneName, since, until));

  const allActions = steps.flatMap((s) => s.actions);
  const toolTotals = tools.reduce(
    (a, t) => ({
      calls: a.calls + t.calls,
      failed: a.failed + t.failed,
      crashes: a.crashes + t.crashes,
    }),
    { calls: 0, failed: 0, crashes: 0 },
  );
  const invalidResponses = calls.filter(
    (c) => c.outcome.includes('invalid') || (c.error ?? '').startsWith('invalid_response'),
  ).length;
  const daysElapsed = Math.max(1, days.filter((d) => Date.parse(d.since) < endMs).length);
  const kpis: AnalysisKpis = {
    days: dayList,
    deliverableLatency: {
      commitments: rangeCommitments.length,
      delivered: latencies.length,
      medianMinutes: median(latencies),
      p90Minutes: quantile(latencies, 0.9),
      neverDelivered: rangeCommitments.length - latencies.length,
    },
    groundedCuriosity: {
      created: curiosities.length,
      grounded,
      share: curiosities.length > 0 ? round(grounded / curiosities.length) : null,
    },
    stateHitRate: { asked, hits, rate: asked > 0 ? round(hits / asked) : null },
    replyStateSimilarity: {
      measured: sims.length,
      median: median(sims),
      mean: sims.length > 0 ? round(sims.reduce((a, b) => a + b, 0) / sims.length) : null,
    },
    mindImpact: {
      replies: impact.replies,
      withThought: impact.withThought,
      withFinding: impact.withFinding,
      thoughtMedian: impact.thought.median,
      findingMedian: impact.finding.median,
    },
    actions: {
      total: allActions.length,
      accepted: allActions.filter((a) => a.accepted).length,
      rejected: allActions.filter((a) => !a.accepted).length,
      offMenu: allActions.filter((a) => !a.accepted && a.reason !== null && OFF_MENU.has(a.reason))
        .length,
    },
    toolCalls: toolTotals.calls,
    toolFailures: toolTotals.failed,
    toolCrashes: toolTotals.crashes,
    invalidResponses,
    stepsPerDay: round(steps.length / daysElapsed, 2),
    costPerDayUsd: round(totalUsd / daysElapsed, 4),
  };

  const settings: AnalysisBundle['settings'] = {
    ...(src.query.settings ?? {}),
    ...(src.settings ?? {}),
  };
  const doc: [keyof AnalysisBundle, unknown][] = [
    ['readme', ANALYSIS_README],
    ['bundleVersion', 1],
    ['contractVersion', CONTRACT_VERSION],
    ['coreVersion', src.query.coreVersion ?? null],
    ['generatedAt', now.toISOString()],
    ['timezone', tz],
    ['from', req.from],
    ['to', req.to],
    ['anonymized', req.anonymize],
    ['settings', settings],
    ['mind', { atStart, atEnd }],
    ['steps', steps],
    ['stateBlocks', stateBlocks],
    ['prompts', prompts],
    ['conversations', conversations],
    ['commitments', commitments],
    ['capabilities', { tools, nodes: caps.items, gaps: caps.gaps }],
    ['asks', asks],
    ['costs', costs],
    ['kpis', kpis],
  ];
  let bytes = 0;
  const parts: string[] = [];
  for (const [key, value] of doc) {
    const text = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > limits.maxBytes)
      return err({
        code: 'too_large',
        message: `the analysis bundle passes ${String(limits.maxBytes)} bytes at "${key}": shorten the range`,
      });
    parts.push(text);
  }
  const text = `{${parts.join(',')}}`;
  return ok(req.anonymize ? anonymizeJsonText(db, text) : text);
}
