import { err, localDayKey, ok, type Result } from '@yuki/kernel';
import {
  CONTRACT_VERSION,
  type MindEvent,
  type MindExportDocument,
  type MindGraph,
} from './contracts.js';
import { resolveDayRange, type ExportError, type ExportLimits } from './export.js';
import { mindExposures, mindImpact } from './mind-impact.js';
import { mindGraph } from './mind-queries.js';
import {
  label,
  parse,
  record,
  toEdge,
  toNode,
  toThought,
  type EdgeRow,
  type EventRow,
  type NodeRow,
  type ThoughtRow,
} from './mind-rows.js';
import { readRunDetail, type QueryContext } from './queries.js';

/** What a mind export reads. */
export type MindExportSources = {
  query: QueryContext;
  /**
   * The inner life's daily cap in USD (`llm.budget.daily_usd × inner_life_share`
   * of the current config); absent when unknown.
   */
  innerLifeCapUsd?: number;
};

/** Range of one mind export: local days, inclusive. */
export type MindExportRequest = { from: string; to: string };

type MindExport = MindExportDocument;
type Run = MindExport['runs'][number];
type ResearchOutcome = NonNullable<Run['research']>['outcome'];

/** The file name of a mind export download. */
export function mindExportFileName(req: MindExportRequest): string {
  return `yuki-mind-${req.from}_${req.to}.json.gz`;
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const byTimeThenId = <T>(time: (x: T) => string, id: (x: T) => string) => {
  return (a: T, b: T): number =>
    time(a).localeCompare(time(b)) || (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0);
};

/** The graph sorted by time then id, so two exports of the same data are identical. */
const sortedGraph = (g: MindGraph, at: string): MindGraph => ({
  ...g,
  at,
  nodes: [...g.nodes].sort(
    byTimeThenId(
      (n) => n.createdAt,
      (n) => n.id,
    ),
  ),
  edges: [...g.edges].sort(
    byTimeThenId(
      (e) => e.createdAt,
      (e) => e.id,
    ),
  ),
  people: [...g.people].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
});

/** The outcome of a research event, from its reason (`answered`, `bored: …`, `no usable outcome`). */
function researchOutcome(e: MindEvent): ResearchOutcome {
  const reason = typeof e.data.reason === 'string' ? e.data.reason : '';
  if (reason === 'answered' || reason === 'progress' || reason === 'no_progress') return reason;
  if (reason.startsWith('bored')) return 'no_progress';
  if (e.data.status === 'answered') return 'answered';
  return 'failed';
}

/**
 * Build the mind export of a local-day range as JSON text: the graph at the
 * start and at the end, every node created or touched with its history and
 * its score over time, links created, the raw event log, thoughts, the runs
 * that worked on the mind (with tools, models and cost), thought ticks and
 * inner-life spend per day, and counts. Every item keeps its label (the
 * owner's export, like `GET /export`). Ordered by time then id, so two
 * exports of the same data differ only in `generatedAt`. The same function
 * serves `GET /api/v1/mind/export` and `yukictl mind export`.
 */
export function buildMindExport(
  src: MindExportSources,
  req: MindExportRequest,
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
  const nowIso = now.toISOString();
  const reachesNow = untilMs > now.getTime();

  // The graph just before the range, and at its end (or now).
  const graphAtStart = sortedGraph(
    mindGraph(db, { to: new Date(sinceMs - 1).toISOString(), nowIso }),
    since,
  );
  const graphAtEnd = reachesNow
    ? sortedGraph(mindGraph(db, { nowIso }), nowIso)
    : sortedGraph(mindGraph(db, { to: new Date(untilMs - 1).toISOString(), nowIso }), until);
  const endAt = graphAtEnd.at;

  // The raw event log of the range.
  const events: MindEvent[] = db
    .prepare<[number, number], EventRow>(
      'SELECT * FROM mind_events WHERE ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms, id',
    )
    .all(sinceMs, untilMs)
    .map((r) => ({
      id: r.id,
      ts: r.ts,
      nodeId: r.node_id,
      type: r.type,
      data: parse(record, r.data_json, {}),
      runId: r.run_id,
      visibility: label(r.visibility_json),
    }));

  const thoughts = db
    .prepare<[number, number], ThoughtRow>(
      'SELECT * FROM thoughts WHERE ts_ms >= ? AND ts_ms < ? ORDER BY ts_ms, id',
    )
    .all(sinceMs, untilMs)
    .map(toThought);

  // Every node created or touched in the range (by an event or a thought).
  const touched = new Set<string>();
  for (const e of events) if (e.nodeId !== null) touched.add(e.nodeId);
  for (const t of thoughts) for (const id of t.nodeIds) touched.add(id);
  const startScore = new Map(graphAtStart.nodes.map((n) => [n.id, n.score]));
  const endScore = new Map(graphAtEnd.nodes.map((n) => [n.id, n.score]));
  const nodeRow = db.prepare<[string], NodeRow>('SELECT * FROM mind_nodes WHERE id = ?');
  const nodes: MindExport['nodes'] = [...touched]
    .flatMap((id) => {
      const row = nodeRow.get(id);
      return row ? [toNode(row)] : [];
    })
    .sort(
      byTimeThenId(
        (n) => n.createdAt,
        (n) => n.id,
      ),
    )
    .map((n) => {
      const own = events.filter((e) => e.nodeId === n.id);
      const history = own.map((e) => ({
        id: e.id,
        ts: e.ts,
        type: e.type,
        data: e.data,
        reason: typeof e.data.reason === 'string' ? e.data.reason : null,
        runId: e.runId,
        visibility: e.visibility,
      }));
      const series: { ts: string; score: number | null }[] = [];
      const atStart = startScore.get(n.id);
      if (atStart !== undefined) series.push({ ts: since, score: atStart });
      for (const e of own)
        if ('score' in e.data) {
          const s = e.data.score;
          series.push({ ts: e.ts, score: typeof s === 'number' ? s : null });
        }
      const atEnd = endScore.get(n.id);
      if (atEnd !== undefined) series.push({ ts: endAt, score: atEnd });
      const createdMs = Date.parse(n.createdAt);
      const round = (x: number | null | undefined): number | null =>
        x === null || x === undefined ? null : Math.round(x * 1000) / 1000;
      return {
        ...n,
        createdInRange: createdMs >= sinceMs && createdMs < untilMs,
        itch: round(atEnd ?? n.score),
        itchAtStart: round(atStart),
        history,
        scoreSeries: series,
      };
    });

  const edges = db
    .prepare<[string, string], EdgeRow>(
      'SELECT * FROM mind_edges WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id',
    )
    .all(since, until)
    .map(toEdge);

  // Runs that worked on the mind: research runs, and any run whose id a mind event of the range carries.
  const runIds = new Set<string>(
    db
      .prepare<[string, string], { id: string }>(
        `SELECT id FROM runs WHERE started_at >= ? AND started_at < ?
           AND (lane = 'internal:research' OR EXISTS (SELECT 1 FROM llm_calls c WHERE c.run_id = runs.id AND c.purpose = 'research'))`,
      )
      .all(since, until)
      .map((r) => r.id),
  );
  for (const e of events) if (e.runId !== null) runIds.add(e.runId);
  const titleOf = new Map(nodes.map((n) => [n.id, n.title]));
  const laneOf = db.prepare<[string], { lane: string | null }>(
    'SELECT lane FROM runs WHERE id = ?',
  );
  const runs: Run[] = [...runIds]
    .flatMap((runId): Run[] => {
      const d = readRunDetail(src.query, runId);
      if (!d) return [];
      const lane = laneOf.get(runId)?.lane ?? null;
      const mine = events.filter((e) => e.runId === runId);
      const researched = mine.find((e) => e.type === 'research' && e.nodeId !== null);
      const firstPurpose = d.llmCalls[0]?.purpose;
      const purpose =
        lane?.startsWith('internal:') === true
          ? lane.slice('internal:'.length)
          : (firstPurpose ?? d.run.kind);
      const curiosityId = researched?.nodeId ?? null;
      return [
        {
          runId,
          startedAt: d.run.startedAt,
          endedAt: d.run.endedAt,
          kind: d.run.kind,
          purpose,
          outcome: d.run.outcome,
          curiosity:
            curiosityId !== null
              ? {
                  id: curiosityId,
                  title: titleOf.get(curiosityId) ?? nodeRow.get(curiosityId)?.title ?? curiosityId,
                }
              : null,
          nodeIds: [...new Set(mine.flatMap((e) => (e.nodeId !== null ? [e.nodeId] : [])))].sort(),
          research:
            researched && researched.nodeId !== null
              ? {
                  nodeId: researched.nodeId,
                  outcome: researchOutcome(researched),
                  reason:
                    typeof researched.data.reason === 'string' ? researched.data.reason : null,
                }
              : null,
          tools: d.run.tools,
          models: d.run.models,
          inputTokens: d.run.inputTokens,
          outputTokens: d.run.outputTokens,
          cachedTokens: d.run.cachedTokens,
          costUsd: d.run.costUsd,
          error: d.run.error,
          visibility: d.visibility,
        },
      ];
    })
    .sort(
      byTimeThenId(
        (r) => r.startedAt,
        (r) => r.runId,
      ),
    );

  // Thought ticks and the inner life's spend per local day.
  const calls = db
    .prepare<
      [number, number],
      { ts: string; purpose: string; attempt: number; inner_life: number; cost_usd: number }
    >(
      `SELECT ts, purpose, attempt, inner_life, cost_usd FROM llm_calls
       WHERE ts_ms >= ? AND ts_ms < ? AND (inner_life = 1 OR purpose = 'mind_tick')`,
    )
    .all(sinceMs, untilMs);
  const ticks: MindExport['ticks'] = days.map((d) => ({
    day: d.day,
    ticks: 0,
    tickCostUsd: 0,
    thoughts: 0,
    innerLifeCalls: 0,
    innerLifeCostUsd: 0,
    innerLifeCapUsd: src.innerLifeCapUsd ?? null,
  }));
  const dayIndex = new Map(ticks.map((t, i) => [t.day, i]));
  const bucket = (ts: string): MindExport['ticks'][number] | undefined => {
    const i = dayIndex.get(localDayKey(new Date(ts), tz));
    return i === undefined ? undefined : ticks[i];
  };
  for (const c of calls) {
    const b = bucket(c.ts);
    if (!b) continue;
    if (c.purpose === 'mind_tick') {
      if (c.attempt === 1) b.ticks++;
      b.tickCostUsd += c.cost_usd;
    }
    if (c.inner_life === 1) {
      b.innerLifeCalls++;
      b.innerLifeCostUsd += c.cost_usd;
    }
  }
  for (const t of thoughts) {
    const b = bucket(t.ts);
    if (b) b.thoughts++;
  }
  for (const t of ticks) {
    t.tickCostUsd = round6(t.tickCostUsd);
    t.innerLifeCostUsd = round6(t.innerLifeCostUsd);
  }

  // Counts.
  const atEnd: Record<string, Record<string, number>> = {};
  for (const n of graphAtEnd.nodes) {
    const byStatus = (atEnd[n.type] ??= {});
    byStatus[n.status] = (byStatus[n.status] ?? 0) + 1;
  }
  const sortedAtEnd = Object.fromEntries(
    Object.keys(atEnd)
      .sort()
      .map((type) => {
        const byStatus = atEnd[type] ?? {};
        return [
          type,
          Object.fromEntries(
            Object.keys(byStatus)
              .sort()
              .map((s) => [s, byStatus[s] ?? 0]),
          ),
        ];
      }),
  );
  const dropped = { bored: 0, crowdedOut: 0, other: 0 };
  let answered = 0;
  for (const e of events) {
    if (e.data.status === 'answered') answered++;
    if (e.data.status === 'dropped') {
      const reason = typeof e.data.reason === 'string' ? e.data.reason : '';
      if (reason === 'crowded_out') dropped.crowdedOut++;
      else if (reason.startsWith('bored')) dropped.bored++;
      else dropped.other++;
    }
  }
  const research = { answered: 0, progress: 0, noProgress: 0, failed: 0 };
  for (const e of events) {
    if (e.type !== 'research') continue;
    const o = researchOutcome(e);
    if (o === 'answered') research.answered++;
    else if (o === 'progress') research.progress++;
    else if (o === 'no_progress') research.noProgress++;
    else research.failed++;
  }
  const runsCost = round6(runs.reduce((a, r) => a + r.costUsd, 0));
  const ticksCost = round6(ticks.reduce((a, t) => a + t.tickCostUsd, 0));
  const stats: MindExport['stats'] = {
    atEnd: sortedAtEnd,
    nodesCreated: nodes.filter((n) => n.createdInRange).length,
    answered,
    dropped,
    research,
    followUpsCreated: edges.filter((e) => e.kind === 'spawned_from').length,
    thoughts: thoughts.length,
    ticks: ticks.reduce((a, t) => a + t.ticks, 0),
    costUsd: { runs: runsCost, ticks: ticksCost, total: round6(runsCost + ticksCost) },
  };

  // Replies built with the inner state, and how close they came to it.
  const exposures = mindExposures(db, src.query.laneName, since, until);

  // Sections in order, checked against the size limit as they are added.
  let bytes = 0;
  const parts: string[] = [];
  const doc: [keyof MindExport, unknown][] = [
    ['exportVersion', 1],
    ['contractVersion', CONTRACT_VERSION],
    ...(src.query.coreVersion !== undefined
      ? ([['coreVersion', src.query.coreVersion]] as [keyof MindExport, unknown][])
      : []),
    ...(src.query.settings !== undefined
      ? ([['settings', src.query.settings]] as [keyof MindExport, unknown][])
      : []),
    ['timezone', tz],
    ['from', req.from],
    ['to', req.to],
    ['generatedAt', nowIso],
    ['graphAtStart', graphAtStart],
    ['graphAtEnd', graphAtEnd],
    ['nodes', nodes],
    ['edges', edges],
    ['events', events],
    ['thoughts', thoughts],
    ['runs', runs],
    ['ticks', ticks],
    ['exposures', exposures],
    ['impact', mindImpact(db, exposures)],
    ['stats', stats],
  ];
  for (const [key, value] of doc) {
    const text = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    bytes += Buffer.byteLength(text) + 1;
    if (bytes > limits.maxBytes)
      return err({
        code: 'too_large',
        message: `the mind export passes ${String(limits.maxBytes)} bytes at "${key}": shorten the range`,
      });
    parts.push(text);
  }
  return ok(`{${parts.join(',')}}`);
}
