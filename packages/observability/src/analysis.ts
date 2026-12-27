import { err, localDayKey, ok, type Config, type Result } from '@yuki/kernel';
import {
  HEARTBEAT_JOB,
  HEARTBEAT_LOG_KEEP,
  REPEAT_WINDOW,
  WEB_SLOT_JOB,
  WEB_SLOT_KEEP,
  aboutOf,
  facingOf,
  heartbeatLog,
  repeatedThought,
  topicOf,
  webSlotEntries,
} from '@yuki/slowloop';
import {
  ANALYSIS_WARNING_CODES,
  CONTRACT_VERSION,
  type Analysis,
  type AnalysisDay,
  type AnalysisWarning,
  type ThoughtItem,
} from './contracts.js';
import { analyseMind } from './analysis-mind.js';
import { resolveDayRange } from './export.js';
import { mindExposures, mindImpact } from './mind-impact.js';
import { mindGraph } from './mind-queries.js';
import { label, parse, record, toThought, type NodeRow, type ThoughtRow } from './mind-rows.js';
import type { QueryContext } from './queries.js';

/** The longest range one analysis covers, in local days. */
export const ANALYSIS_MAX_DAYS = 31;

/** The settings an analysis compares against (from the current config). */
export type AnalysisSettings = {
  /** `llm.budget.daily_usd × inner_life_share`; absent when unknown. */
  innerLifeCapUsd?: number;
  /** `mind.boredom.max_topic_share`. */
  maxTopicShare: number;
  /** `mind.curiosities.self_share`. */
  selfShare: number;
  /** `mind.research.itch_threshold`. */
  itchThreshold: number;
  /** `mind.research.web_slots_per_day`. */
  webSlotsPerDay: number;
  /** `mind.thoughts.keep_days`; absent when unknown. */
  thoughtsKeepDays?: number;
};

/** The analysis settings of a config. */
export function analysisSettingsOf(config: Pick<Config, 'mind' | 'llm'>): AnalysisSettings {
  return {
    innerLifeCapUsd: config.llm.budget.daily_usd * config.llm.budget.inner_life_share,
    maxTopicShare: config.mind.boredom.max_topic_share,
    selfShare: config.mind.curiosities.self_share,
    itchThreshold: config.mind.research.itch_threshold,
    webSlotsPerDay: config.mind.research.web_slots_per_day,
    thoughtsKeepDays: config.mind.thoughts.keep_days,
  };
}

/** What an analysis reads. */
export type AnalysisSources = { query: QueryContext; settings: AnalysisSettings };

/** Why an analysis was refused. */
export type AnalysisError = { code: 'bad_range'; message: string };

/** Days with fewer thoughts than this are not judged for an inward lean (as the tick's nudge). */
const MIN_THOUGHTS_FOR_SHARE = 4;
/** Fewer research runs than this are too few to call one topic dominant (as the fairness rule). */
const MIN_RUNS_FOR_SHARE = 3;
/** Fewer heartbeats than this are too few to judge the promise share (as the balance). */
const MIN_HEARTBEATS_FOR_SHARE = 6;
/** Web slots under this share of the cap count as under-used. */
const UNDERUSE_SHARE = 0.2;
const PROMISE_SHARE = 1 / 3;
const EXCERPT_CHARS = 160;
const TOP_TOPICS = 10;
const CLUSTERS = 5;
const CLUSTER_THOUGHTS = 4;

const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const share = (part: number, total: number): number | null =>
  total > 0 ? round3(part / total) : null;
const pct = (n: number): string => `${String(Math.round(n * 100))}%`;
const usd = (n: number): string => `$${n.toFixed(2)}`;
const plural = (n: number, word: string): string => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
const excerpt = (text: string): string => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > EXCERPT_CHARS ? `${t.slice(0, EXCERPT_CHARS - 1)}…` : t;
};

/** The repetition of a run of thoughts, by the rumination guard's own rule. */
export function analyseRepetition(
  before: readonly ThoughtItem[],
  thoughts: readonly ThoughtItem[],
): Analysis['repetition'] {
  const seq = [...before.slice(-REPEAT_WINDOW), ...thoughts];
  const start = seq.length - thoughts.length;
  const parent = seq.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r] ?? r;
    return r;
  };
  let run = 0;
  let longest = 0;
  let longestAt: string | null = null;
  let repeating = 0;
  for (let i = start; i < seq.length; i++) {
    const t = seq[i];
    if (t === undefined) continue;
    // Newest first, like the tick's recent thoughts.
    const recent = seq.slice(Math.max(0, i - REPEAT_WINDOW), i).reverse();
    const hit = repeatedThought(
      t.text,
      recent.map((r) => r.text),
    );
    if (hit === undefined) {
      run = 0;
      continue;
    }
    repeating++;
    run++;
    if (run > longest) {
      longest = run;
      longestAt = seq[i - run + 1]?.ts ?? t.ts;
    }
    const j = i - 1 - recent.findIndex((r) => r.text === hit);
    parent[find(i)] = find(j);
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < seq.length; i++) {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  }
  const clusters = [...groups.values()]
    .filter((g) => g.length >= 2 && g.some((i) => i >= start))
    .sort((a, b) => b.length - a.length || (a[0] ?? 0) - (b[0] ?? 0))
    .slice(0, CLUSTERS)
    .map((g) => ({
      size: g.length,
      thoughts: g.slice(0, CLUSTER_THOUGHTS).flatMap((i) => {
        const t = seq[i];
        return t
          ? [{ id: t.id, ts: t.ts, excerpt: excerpt(t.text), visibility: t.visibility }]
          : [];
      }),
    }));
  return {
    thoughts: thoughts.length,
    repeating,
    share: share(repeating, thoughts.length),
    longestRun: longest,
    longestRunAt: longestAt,
    window: REPEAT_WINDOW,
    clusters,
  };
}

/**
 * The warnings of an analysis, computed by code from its numbers: a topic
 * above its share of research, inward days, a run of repeating thoughts, web
 * slots under- or over-used, the inner life at its cap, silent days, promises
 * taking a third of the heartbeats, and runs left interrupted. Days that are
 * not over yet are never judged.
 */
export function analysisWarnings(
  a: Omit<Analysis, 'warnings'>,
  interrupted: { runs: number; webSlots: number },
): AnalysisWarning[] {
  const out: AnalysisWarning[] = [];
  const done = a.days.filter((d) => d.complete);

  const r = a.repetition;
  if (r.longestRun >= 3)
    out.push({
      code: 'repetition_run',
      text: `${String(r.longestRun)} thoughts in a row repeated recent ones (${String(r.repeating)} of ${String(r.thoughts)} thoughts repeated one).`,
      days: [],
      numbers: { longestRun: r.longestRun, repeating: r.repeating, thoughts: r.thoughts },
    });

  const t = a.topics;
  if (t.researchRuns >= MIN_RUNS_FOR_SHARE)
    for (const topic of t.top)
      if (topic.share > t.maxTopicShare)
        out.push({
          code: 'topic_dominates',
          text: `"${topic.title}" took ${pct(topic.share)} of the research (${String(topic.runs)} of ${String(t.researchRuns)} runs); the limit is ${pct(t.maxTopicShare)}.`,
          days: [],
          numbers: {
            runs: topic.runs,
            researchRuns: t.researchRuns,
            share: topic.share,
            maxTopicShare: t.maxTopicShare,
          },
        });

  const inward = done
    .filter((d) => d.thoughts.total >= MIN_THOUGHTS_FOR_SHARE)
    .map((d) => ({ day: d.day, share: d.thoughts.inward / d.thoughts.total }))
    .filter((d) => d.share > 0.5);
  if (inward.length > 0) {
    const worst = inward.reduce((x, y) => (y.share > x.share ? y : x));
    out.push({
      code: 'inward_days',
      text: `More than half of her thoughts faced inward on ${plural(inward.length, 'day')} (most: ${pct(worst.share)} on ${worst.day}).`,
      days: inward.map((d) => d.day),
      numbers: { days: inward.length, worstShare: round3(worst.share), limit: 0.5 },
    });
  }

  const silent = done.filter((d) => d.thoughts.total === 0);
  if (silent.length > 0)
    out.push({
      code: 'silent_days',
      text: `No thought at all on ${plural(silent.length, 'day')} (thoughts happen outside quiet hours).`,
      days: silent.map((d) => d.day),
      numbers: { days: silent.length },
    });

  const p = a.promises;
  const beats = a.days.reduce((n, d) => n + (d.heartbeats?.total ?? 0), 0);
  if (beats >= MIN_HEARTBEATS_FOR_SHARE && p.heartbeats / beats >= PROMISE_SHARE)
    out.push({
      code: 'promise_heavy',
      text: `Promises took ${pct(p.heartbeats / beats)} of the heartbeats (${String(p.heartbeats)} of ${String(beats)}); a third or more crowds out her own time.`,
      days: [],
      numbers: {
        promiseHeartbeats: p.heartbeats,
        heartbeats: beats,
        share: round3(p.heartbeats / beats),
        limit: round3(PROMISE_SHARE),
      },
    });

  const slotDays = done.flatMap((d) => (d.webSlots ? [{ day: d, slots: d.webSlots }] : []));
  const under = slotDays.filter(
    (x) =>
      x.slots.cap > 0 && x.slots.used < UNDERUSE_SHARE * x.slots.cap && x.day.readyCuriosities > 0,
  );
  if (under.length > 0) {
    const cap = under[0]?.slots.cap ?? 0;
    out.push({
      code: 'web_underuse',
      text: `Web slots stayed under ${pct(UNDERUSE_SHARE)} of the daily ${String(cap)} on ${plural(under.length, 'day')} while curiosities were itchy enough to research.`,
      days: under.map((x) => x.day.day),
      numbers: { days: under.length, cap, limitShare: UNDERUSE_SHARE },
    });
  }
  if (
    slotDays.length >= 2 &&
    slotDays.every((x) => x.slots.cap > 0 && x.slots.used >= x.slots.cap)
  ) {
    const cap = slotDays[0]?.slots.cap ?? 0;
    out.push({
      code: 'web_overuse',
      text: `Every day used all ${String(cap)} web slots: the cap, not her interest, set the pace.`,
      days: slotDays.map((x) => x.day.day),
      numbers: { days: slotDays.length, cap },
    });
  }

  const capped = done.filter(
    (d) =>
      d.innerLifeCapUsd !== null && d.innerLifeCapUsd > 0 && d.innerLifeUsd >= d.innerLifeCapUsd,
  );
  if (capped.length > 0) {
    const cap = capped[0]?.innerLifeCapUsd ?? 0;
    out.push({
      code: 'inner_life_cap',
      text: `Inner-life spend reached its cap of ${usd(cap)} on ${plural(capped.length, 'day')}.`,
      days: capped.map((d) => d.day),
      numbers: { days: capped.length, capUsd: round6(cap) },
    });
  }

  if (interrupted.runs > 0 || interrupted.webSlots > 0)
    out.push({
      code: 'interrupted_runs',
      text:
        interrupted.runs > 0
          ? `${plural(interrupted.runs, 'run')} ${interrupted.runs === 1 ? 'was' : 'were'} left interrupted (the process stopped while ${interrupted.runs === 1 ? 'it' : 'they'} ran).`
          : `${plural(interrupted.webSlots, 'web slot')} broke off before a result.`,
      days: [],
      numbers: { runs: interrupted.runs, webSlots: interrupted.webSlots },
    });

  const order = new Map<string, number>([
    ['repetition_run', 0],
    ['topic_dominates', 1],
    ['inward_days', 2],
    ['silent_days', 3],
    ['promise_heavy', 4],
    ['web_underuse', 5],
    ['web_overuse', 6],
    ['inner_life_cap', 7],
    ['interrupted_runs', 8],
  ]);
  return out.sort(
    (x, y) =>
      (order.get(x.code) ?? ANALYSIS_WARNING_CODES.length) -
      (order.get(y.code) ?? ANALYSIS_WARNING_CODES.length),
  );
}

type PromiseRow = {
  id: string;
  status: string;
  created_at: string;
  merged_into: string | null;
  waiting: number | null;
};

/**
 * Analyse what her inner life did in a range of local days (at most
 * {@link ANALYSIS_MAX_DAYS}): per day thoughts (outward and inward), thought
 * ticks, research and discovery runs, web slots, heartbeats by kind, inner-life
 * spend against its cap and total spend; research topics; repeating thoughts
 * by the rumination guard's rule; curiosities and promises; and warnings
 * computed from those numbers. Read only: it changes nothing. Every
 * compartment is counted and examples keep their labels (the owner's view).
 * Serves `GET /api/v1/analysis` and `yukictl analyze`.
 */
export function buildAnalysis(
  src: AnalysisSources,
  req: { from: string; to: string },
  now: Date,
): Result<Analysis, AnalysisError> {
  const tz = src.query.timezone;
  const db = src.query.db;
  const cfg = src.settings;
  const range = resolveDayRange(req, tz, ANALYSIS_MAX_DAYS);
  if (!range.ok) return err({ code: 'bad_range', message: range.error.message });
  const { since, until } = range.value;
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const endMs = Math.min(untilMs, nowMs);
  const dayOf = (ts: string): string => localDayKey(new Date(ts), tz);

  const days: AnalysisDay[] = range.value.days.map((d) => ({
    day: d.day,
    complete: Date.parse(d.until) <= nowMs,
    thoughts: { total: 0, outward: 0, inward: 0, inferred: 0 },
    ticks: 0,
    researchRuns: 0,
    discoveryRuns: 0,
    webSlots: null,
    readyCuriosities: 0,
    heartbeats: null,
    innerLifeUsd: 0,
    innerLifeCapUsd: cfg.innerLifeCapUsd ?? null,
    spendUsd: 0,
  }));
  const byDay = new Map(days.map((d) => [d.day, d]));
  const at = (ts: string): AnalysisDay | undefined => byDay.get(dayOf(ts));

  // Thoughts, and the few before the range the first ones are compared with.
  const thoughts = db
    .prepare<[number, number], ThoughtRow>(
      'SELECT * FROM thoughts WHERE ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms, id',
    )
    .all(sinceMs, untilMs)
    .map(toThought);
  const before = db
    .prepare<[number, number], ThoughtRow>(
      'SELECT * FROM thoughts WHERE ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?',
    )
    .all(sinceMs, REPEAT_WINDOW)
    .map(toThought)
    .reverse();
  for (const t of thoughts) {
    const d = at(t.ts);
    if (!d) continue;
    d.thoughts.total++;
    if ((t.facing ?? facingOf(t.text)) === 'inward') d.thoughts.inward++;
    else d.thoughts.outward++;
    if (t.facing === null) d.thoughts.inferred++;
  }

  // Model calls: thought ticks, inner-life spend and all spend.
  const calls = db
    .prepare<
      [number, number],
      { ts: string; purpose: string; attempt: number; inner_life: number; cost_usd: number }
    >(
      'SELECT ts, purpose, attempt, inner_life, cost_usd FROM llm_calls WHERE ts_ms >= ? AND ts_ms < ?',
    )
    .all(sinceMs, untilMs);
  for (const c of calls) {
    const d = at(c.ts);
    if (!d) continue;
    if (c.purpose === 'mind_tick' && c.attempt === 1) d.ticks++;
    if (c.inner_life === 1) d.innerLifeUsd += c.cost_usd;
    d.spendUsd += c.cost_usd;
  }
  for (const d of days) {
    d.innerLifeUsd = round6(d.innerLifeUsd);
    d.spendUsd = round6(d.spendUsd);
  }

  // Research runs: the research events of curiosities (one per run), with their topic.
  const nodeRow = db.prepare<[string], NodeRow>('SELECT * FROM mind_nodes WHERE id = ?');
  const nodes = new Map<string, NodeRow | undefined>();
  const node = (id: string): NodeRow | undefined => {
    if (!nodes.has(id)) nodes.set(id, nodeRow.get(id));
    return nodes.get(id);
  };
  const asNode = (r: NodeRow) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    data: parse(record, r.data_json, {}),
  });
  const research = db
    .prepare<[number, number], { id: number; ts: string; node_id: string; run_id: string | null }>(
      "SELECT id, ts, node_id, run_id FROM mind_events WHERE type = 'research' AND node_id IS NOT NULL AND ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms, id",
    )
    .all(sinceMs, untilMs);
  const seenRuns = new Set<string>();
  const topics = new Map<string, { runs: number; root: NodeRow | undefined; first: NodeRow }>();
  let researchRuns = 0;
  let selfRuns = 0;
  for (const e of research) {
    const key = e.run_id ?? `event:${String(e.id)}`;
    if (seenRuns.has(key)) continue;
    seenRuns.add(key);
    const n = node(e.node_id);
    if (!n) continue;
    researchRuns++;
    const d = at(e.ts);
    if (d) d.researchRuns++;
    if (aboutOf(asNode(n)) === 'self') selfRuns++;
    const topic = topicOf(asNode(n));
    const entry = topics.get(topic) ?? { runs: 0, root: node(topic), first: n };
    entry.runs++;
    topics.set(topic, entry);
  }
  const top = [...topics.entries()]
    .sort((a, b) => b[1].runs - a[1].runs || (a[0] < b[0] ? -1 : 1))
    .slice(0, TOP_TOPICS)
    .map(([topic, e]) => {
      const shown = e.root ?? e.first;
      return {
        topic,
        title: shown.title,
        runs: e.runs,
        share: round3(e.runs / researchRuns),
        about: aboutOf(asNode(shown)),
        visibility: label(shown.visibility_json),
      };
    });

  // Discovery roams: the mind's own runs; the heartbeat's come from the web slot log below.
  for (const r of db
    .prepare<[string, string], { started_at: string }>(
      "SELECT started_at FROM runs WHERE lane = 'internal:discovery' AND started_at >= ? AND started_at < ?",
    )
    .all(since, until)) {
    const d = at(r.started_at);
    if (d) d.discoveryRuns++;
  }

  // The bounded logs in the job states, and how far back they reach.
  const jobState = db.prepare<[string], { state_json: string }>(
    'SELECT state_json FROM jobs WHERE name = ?',
  );
  const stateOf = (name: string): unknown => {
    const row = jobState.get(name);
    return row ? parse(record, row.state_json, {}) : {};
  };
  const slots = webSlotEntries(stateOf(WEB_SLOT_JOB));
  const webSlotsFrom = slots.length >= WEB_SLOT_KEEP ? (slots[0]?.at ?? null) : null;
  const beats = heartbeatLog(stateOf(HEARTBEAT_JOB));
  const heartbeatsFrom = beats.length >= HEARTBEAT_LOG_KEEP ? (beats[0]?.at ?? null) : null;
  const covered = (from: string | null, d: { since: string }): boolean =>
    from === null || Date.parse(from) <= Date.parse(d.since);
  range.value.days.forEach((r, i) => {
    const d = days[i];
    if (!d || Date.parse(r.since) > nowMs) return;
    if (covered(webSlotsFrom, r)) d.webSlots = { used: 0, interrupted: 0, cap: cfg.webSlotsPerDay };
    if (covered(heartbeatsFrom, r))
      d.heartbeats = { promise: 0, roam: 0, inner: 0, rest: 0, total: 0 };
  });
  let interruptedSlots = 0;
  for (const e of slots) {
    const d = byDay.get(e.day);
    if (!d) continue;
    if (e.status === 'interrupted') interruptedSlots++;
    if (!d.webSlots) continue;
    if (e.status === 'interrupted') d.webSlots.interrupted++;
    else {
      d.webSlots.used++;
      if (e.by === 'heartbeat' && e.kind === 'discovery') d.discoveryRuns++;
    }
  }
  for (const e of beats) {
    const ms = Date.parse(e.at);
    if (!(ms >= sinceMs && ms < untilMs)) continue;
    const h = at(e.at)?.heartbeats;
    if (!h) continue;
    h[e.group]++;
    h.total++;
  }

  // Curiosities open and ready to research at the end of each day (or now, for today).
  const openAtDayEnd = new Map<string, number>();
  range.value.days.forEach((r, i) => {
    const d = days[i];
    if (!d || Date.parse(r.since) > nowMs) return;
    const to = new Date(Math.min(Date.parse(r.until), nowMs) - 1).toISOString();
    const open = mindGraph(db, { to, types: ['curiosity'], nowIso }).nodes.filter(
      (n) => n.status === 'open',
    );
    openAtDayEnd.set(d.day, open.length);
    d.readyCuriosities = open.filter((n) => (n.score ?? 0) >= cfg.itchThreshold).length;
  });

  // Curiosities: the graph at the start and the end, and what happened between.
  const atStart = mindGraph(db, {
    to: new Date(sinceMs - 1).toISOString(),
    types: ['curiosity'],
    nowIso,
  }).nodes;
  const atEnd = mindGraph(db, {
    ...(untilMs > nowMs ? {} : { to: new Date(untilMs - 1).toISOString() }),
    types: ['curiosity'],
    nowIso,
  }).nodes;
  const openAtStart = atStart.filter((n) => n.status === 'open').length;
  const openEnd = atEnd.filter((n) => n.status === 'open');
  const events = db
    .prepare<[number, number], { node_id: string | null; type: string; data_json: string }>(
      'SELECT node_id, type, data_json FROM mind_events WHERE ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms, id',
    )
    .all(sinceMs, untilMs);
  const dropped = { bored: 0, crowdedOut: 0, other: 0 };
  let answered = 0;
  let merged = 0;
  for (const e of events) {
    if (e.node_id === null || node(e.node_id)?.type !== 'curiosity') continue;
    if (e.type === 'merged') merged++;
    const data = parse(record, e.data_json, {});
    if (data.status === 'answered') answered++;
    if (data.status === 'dropped') {
      const reason = typeof data.reason === 'string' ? data.reason : '';
      if (reason === 'crowded_out') dropped.crowdedOut++;
      else if (reason.startsWith('bored')) dropped.bored++;
      else dropped.other++;
    }
  }
  const created = db
    .prepare<[string, string], { type: string; n: number }>(
      // Her own creations: not nodes copied from the old stores, nor person anchors.
      "SELECT type, count(*) AS n FROM mind_nodes WHERE created_at >= ? AND created_at < ? AND legacy_ref IS NULL AND type != 'person' GROUP BY type",
    )
    .all(since, until);
  const relatedLinks =
    db
      .prepare<[string, string], { n: number }>(
        "SELECT count(*) AS n FROM mind_edges WHERE kind = 'related_to' AND created_at >= ? AND created_at < ?",
      )
      .get(since, until)?.n ?? 0;

  // Promises: their status at the start and the end, from the revisions (each the state before a change).
  const promiseRows = db
    .prepare<[], PromiseRow>(
      `SELECT m.id, m.status, m.created_at, m.merged_into, s.waiting_on_other AS waiting
         FROM memories m LEFT JOIN promise_states s ON s.memory_id = m.id
        WHERE m.kind = 'promise'`,
    )
    .all();
  const revisions = new Map<string, { status: string; ms: number }[]>();
  for (const r of db
    .prepare<[], { memory_id: string; status: string; ts: string }>(
      `SELECT r.memory_id, r.status, r.ts FROM memory_revisions r
         JOIN memories m ON m.id = r.memory_id WHERE m.kind = 'promise' ORDER BY r.memory_id, r.rev`,
    )
    .all())
    revisions.set(r.memory_id, [
      ...(revisions.get(r.memory_id) ?? []),
      { status: r.status, ms: Date.parse(r.ts) },
    ]);
  const statusAt = (p: PromiseRow, ms: number): string | undefined => {
    if (Date.parse(p.created_at) >= ms) return undefined;
    return (revisions.get(p.id) ?? []).find((r) => r.ms >= ms)?.status ?? p.status;
  };
  let promisesCreated = 0;
  let closed = 0;
  let droppedPromises = 0;
  let openAtEndPromises = 0;
  let waiting = 0;
  for (const p of promiseRows) {
    const createdMs = Date.parse(p.created_at);
    if (createdMs >= sinceMs && createdMs < untilMs) promisesCreated++;
    const a = statusAt(p, sinceMs);
    const b = statusAt(p, endMs);
    if (b === 'done' && a !== 'done') closed++;
    if (b === 'archived' && a !== 'archived' && p.merged_into === null) droppedPromises++;
    if (b === 'open') {
      openAtEndPromises++;
      if (p.waiting === 1) waiting++;
    }
  }
  const heartbeatTotal = days.reduce((n, d) => n + (d.heartbeats?.total ?? 0), 0);
  const promiseBeats = days.reduce((n, d) => n + (d.heartbeats?.promise ?? 0), 0);

  const interruptedRuns =
    db
      .prepare<[string, string], { n: number }>(
        "SELECT count(*) AS n FROM runs WHERE outcome = 'interrupted' AND started_at >= ? AND started_at < ?",
      )
      .get(since, until)?.n ?? 0;

  const selfAtEnd = openEnd.filter((n) => aboutOf(n) === 'self').length;
  const base: Omit<Analysis, 'warnings'> = {
    contractVersion: CONTRACT_VERSION,
    timezone: tz,
    from: req.from,
    to: req.to,
    generatedAt: nowIso,
    coverage: {
      heartbeatsFrom,
      webSlotsFrom,
      thoughtsKeptDays: cfg.thoughtsKeepDays ?? null,
    },
    days,
    topics: {
      researchRuns,
      selfRuns,
      selfShare: share(selfRuns, researchRuns),
      maxTopicShare: cfg.maxTopicShare,
      top,
    },
    repetition: analyseRepetition(before, thoughts),
    curiosities: {
      openAtStart,
      openAtEnd: openEnd.length,
      created: created.find((c) => c.type === 'curiosity')?.n ?? 0,
      answered,
      dropped,
      merged,
      selfShareAtEnd: share(selfAtEnd, openEnd.length),
      selfShareCap: cfg.selfShare,
      relatedLinksCreated: relatedLinks,
      nodesCreated: created.reduce((n, c) => n + c.n, 0),
    },
    promises: {
      created: promisesCreated,
      closed,
      dropped: droppedPromises,
      openAtEnd: openAtEndPromises,
      waitingOnOther: waiting,
      heartbeats: promiseBeats,
      heartbeatShare: share(promiseBeats, heartbeatTotal),
    },
    impact: mindImpact(db, mindExposures(db, src.query.laneName, since, until)),
    ...analyseMind({
      db,
      timezone: tz,
      laneName: src.query.laneName,
      days: range.value.days,
      since,
      until,
      nowMs,
      openAtDayEnd,
      openAtEnd: openEnd,
      node,
    }),
  };
  return ok({
    ...base,
    warnings: analysisWarnings(base, { runs: interruptedRuns, webSlots: interruptedSlots }),
  });
}
