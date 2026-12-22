import { localDayKey } from '@yuki/kernel';
import type { Db } from '@yuki/memory';
import type { LaneNamer } from '@yuki/context';
import { aboutOf, opinionHistory, topicOf } from '@yuki/slowloop';
import { z } from 'zod';
import type { Analysis, AnalysisLifecycle, AnalysisOpinion } from './contracts.js';
import { label, parse, record, type NodeRow } from './mind-rows.js';

/** The parts of an analysis about where her mind goes and what reaches her replies. */
export type MindSections = Pick<
  Analysis,
  'influence' | 'lifecycle' | 'thoughtDays' | 'opinions' | 'topicDays' | 'health'
>;

/** What {@link analyseMind} reads. */
export type MindSectionsInput = {
  db: Db;
  timezone: string;
  laneName: LaneNamer;
  days: readonly { day: string; since: string; until: string }[];
  since: string;
  until: string;
  nowMs: number;
  /** Open curiosities at the end of each begun day (the caller replays the graph once per day). */
  openAtDayEnd: ReadonlyMap<string, number>;
  /** Open curiosities at the end of the range. */
  openAtEnd: readonly { id: string; createdAt: string }[];
  /** A mind node by id (cached by the caller). */
  node: (id: string) => NodeRow | undefined;
};

const NOTES_SHOWN = 20;
const TOP_NODES = 10;
const DAY_MS = 86_400_000;
const ids = z.array(z.string());
const notesArgs = z.object({ path: z.string() });
/** Run outcomes that are not an error or a limit. */
const FINE = new Set(['replied', 'no_reply', 'running', 'interrupted', 'aborted']);

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Where her mind went and what of it reached replies, from stored data only:
 * context inclusion and notes opened in chat (never called influence), the
 * curiosity lifecycle per day, topic spread of thoughts and research per day,
 * her stored opinions with their history, and operational signals. Read only.
 */
export function analyseMind(input: MindSectionsInput): MindSections {
  const { db, since, until } = input;
  const dayOf = (ts: string): string => localDayKey(new Date(ts), input.timezone);
  const begun = (d: { since: string }): boolean => Date.parse(d.since) <= input.nowMs;
  const asNode = (r: NodeRow) => ({
    id: r.id,
    title: r.title,
    body: r.body,
    data: parse(record, r.data_json, {}),
  });
  const laneText = (lane: string): string => input.laneName(lane).name;

  // ---- Influence: context inclusion and notes opened (facts).
  const firstThought =
    db
      .prepare<[], { ts: string }>(
        'SELECT ts FROM mind_exposure WHERE thought_id IS NOT NULL ORDER BY ts LIMIT 1',
      )
      .get()?.ts ?? null;
  const firstNodes =
    db
      .prepare<[], { ts: string }>(
        'SELECT ts FROM mind_exposure WHERE node_ids_json IS NOT NULL ORDER BY ts LIMIT 1',
      )
      .get()?.ts ?? null;
  const chatRuns =
    db
      .prepare<[string, string], { n: number }>(
        "SELECT count(*) AS n FROM runs WHERE kind = 'chat' AND started_at >= ? AND started_at < ?",
      )
      .get(since, until)?.n ?? 0;
  const opened = db
    .prepare<
      [string, string],
      { run_id: string; ts: string; args: string; lane: string | null; taint_json: string | null }
    >(
      `SELECT t.run_id, t.ts, t.args_json_redacted AS args, r.lane, r.taint_json
         FROM tool_calls t JOIN runs r ON r.id = t.run_id
        WHERE t.tool = 'notes_read' AND t.ok = 1 AND r.kind = 'chat' AND t.ts >= ? AND t.ts < ?
        ORDER BY t.ts DESC, t.id DESC`,
    )
    .all(since, until);
  const openedRuns = new Set(opened.map((o) => o.run_id));
  const items = opened.slice(0, NOTES_SHOWN).map((o) => ({
    runId: o.run_id,
    ts: o.ts,
    lane: o.lane === null ? '' : laneText(o.lane),
    note: parse(notesArgs, o.args, { path: '' }).path || null,
    visibility: o.taint_json === null ? { kind: 'public' as const } : label(o.taint_json),
  }));
  const exposures = db
    .prepare<[string, string], { node_ids_json: string | null }>(
      'SELECT node_ids_json FROM mind_exposure WHERE ts >= ? AND ts < ?',
    )
    .all(since, until)
    .filter((r) => r.node_ids_json !== null)
    .map((r) => parse(ids, r.node_ids_json ?? '[]', []));
  let contextNodes: MindSections['influence']['contextNodes'] = null;
  if (exposures.length > 0) {
    const counts = new Map<string, number>();
    for (const list of exposures)
      for (const id of new Set(list)) counts.set(id, (counts.get(id) ?? 0) + 1);
    contextNodes = {
      replies: exposures.length,
      withNodes: exposures.filter((l) => l.length > 0).length,
      top: [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .slice(0, TOP_NODES)
        .map(([id, n]) => {
          const r = input.node(id);
          return {
            nodeId: id,
            title: r?.title ?? null,
            type: r?.type ?? null,
            replies: n,
            visibility: r ? label(r.visibility_json) : null,
          };
        }),
    };
  }

  // ---- Curiosity lifecycle per day.
  const lifeDays = new Map<string, AnalysisLifecycle['days'][number]>(
    input.days.map((d) => [
      d.day,
      {
        day: d.day,
        created: 0,
        answered: 0,
        dropped: { bored: 0, crowdedOut: 0, other: 0 },
        merged: 0,
        openAtEnd: begun(d) ? (input.openAtDayEnd.get(d.day) ?? 0) : null,
      },
    ]),
  );
  for (const r of db
    .prepare<[string, string], { created_at: string }>(
      "SELECT created_at FROM mind_nodes WHERE type = 'curiosity' AND created_at >= ? AND created_at < ?",
    )
    .all(since, until)) {
    const d = lifeDays.get(dayOf(r.created_at));
    if (d) d.created++;
  }
  const outcomes = new Map<string, number>();
  const seenResearch = new Set<string>();
  for (const e of db
    .prepare<
      [string, string],
      {
        id: number;
        ts: string;
        node_id: string;
        type: string;
        data_json: string;
        run_id: string | null;
      }
    >(
      `SELECT e.id, e.ts, e.node_id, e.type, e.data_json, e.run_id FROM mind_events e
         JOIN mind_nodes n ON n.id = e.node_id
        WHERE n.type = 'curiosity' AND e.ts >= ? AND e.ts < ? ORDER BY e.ts_ms, e.id`,
    )
    .all(since, until)) {
    const d = lifeDays.get(dayOf(e.ts));
    const data = parse(record, e.data_json, {});
    const reason = typeof data.reason === 'string' ? data.reason : '';
    if (e.type === 'research') {
      const key = e.run_id ?? `event:${String(e.id)}`;
      if (!seenResearch.has(key)) {
        seenResearch.add(key);
        const outcome = reason.startsWith('bored') ? 'bored' : reason || 'unknown';
        outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      }
    }
    if (!d) continue;
    if (e.type === 'merged') d.merged++;
    if (data.status === 'answered') d.answered++;
    if (data.status === 'dropped') {
      if (reason === 'crowded_out') d.dropped.crowdedOut++;
      else if (reason.startsWith('bored')) d.dropped.bored++;
      else d.dropped.other++;
    }
  }
  const endMs = Math.min(Date.parse(until), input.nowMs);
  const openAge = { under1d: 0, d1to3: 0, d3to7: 0, over7d: 0 };
  for (const n of input.openAtEnd) {
    const age = (endMs - Date.parse(n.createdAt)) / DAY_MS;
    if (age < 1) openAge.under1d++;
    else if (age < 3) openAge.d1to3++;
    else if (age < 7) openAge.d3to7++;
    else openAge.over7d++;
  }
  const researched = new Set(
    db
      .prepare<[], { node_id: string }>(
        "SELECT DISTINCT node_id FROM mind_events WHERE type = 'research' AND node_id IS NOT NULL",
      )
      .all()
      .map((r) => r.node_id),
  );

  // ---- Topic spread of thoughts per day.
  const thoughtNodes = new Map<string, { nodes: Set<string>; topics: Set<string> }>();
  for (const t of db
    .prepare<[string, string], { ts: string; node_ids_json: string }>(
      'SELECT ts, node_ids_json FROM thoughts WHERE ts >= ? AND ts < ?',
    )
    .all(since, until)) {
    const day = dayOf(t.ts);
    const entry = thoughtNodes.get(day) ?? { nodes: new Set<string>(), topics: new Set<string>() };
    for (const id of parse(ids, t.node_ids_json, [])) {
      entry.nodes.add(id);
      const n = input.node(id);
      entry.topics.add(n ? topicOf(asNode(n)) : id);
    }
    thoughtNodes.set(day, entry);
  }

  // ---- Research concentration per day.
  const research = new Map<
    string,
    { runs: number; self: number; topics: Map<string, { runs: number; title: string }> }
  >();
  const seenRuns = new Set<string>();
  for (const e of db
    .prepare<[string, string], { id: number; ts: string; node_id: string; run_id: string | null }>(
      "SELECT id, ts, node_id, run_id FROM mind_events WHERE type = 'research' AND node_id IS NOT NULL AND ts >= ? AND ts < ? ORDER BY ts_ms, id",
    )
    .all(since, until)) {
    const key = e.run_id ?? `event:${String(e.id)}`;
    if (seenRuns.has(key)) continue;
    seenRuns.add(key);
    const n = input.node(e.node_id);
    if (!n) continue;
    const day = dayOf(e.ts);
    const entry = research.get(day) ?? {
      runs: 0,
      self: 0,
      topics: new Map<string, { runs: number; title: string }>(),
    };
    entry.runs++;
    if (aboutOf(asNode(n)) === 'self') entry.self++;
    const topic = topicOf(asNode(n));
    const t = entry.topics.get(topic) ?? { runs: 0, title: input.node(topic)?.title ?? n.title };
    t.runs++;
    entry.topics.set(topic, t);
    research.set(day, entry);
  }

  // ---- Stored opinions: active at the end or changed in the range.
  const opinionRows = db
    .prepare<[], NodeRow>(
      "SELECT * FROM mind_nodes WHERE type = 'opinion' ORDER BY updated_at DESC",
    )
    .all();
  const timeline = db.prepare<[string], { ts: string; data_json: string; run_id: string | null }>(
    'SELECT ts, data_json, run_id FROM mind_events WHERE node_id = ? ORDER BY ts_ms, id',
  );
  const opinions: AnalysisOpinion[] = [];
  for (const r of opinionRows) {
    if (r.created_at >= until) continue;
    const events = timeline.all(r.id);
    const changedInRange = events.some((e) => e.ts >= since && e.ts < until);
    if (r.status !== 'active' && !changedInRange) continue;
    const data = parse(record, r.data_json, {});
    opinions.push({
      nodeId: r.id,
      statement: r.title,
      status: r.status,
      confidence: r.score,
      createdAt: r.created_at,
      changedInRange,
      visibility: label(r.visibility_json),
      history: opinionHistory({ data }).map((h) => ({
        at: h.at,
        statement: h.statement,
        confidence: h.confidence,
        reason: h.reason ?? null,
        runId: h.runId ?? null,
      })),
      majorChanges: events.flatMap((e) => {
        const t = parse(record, e.data_json, {}).timeline;
        return typeof t === 'string' ? [{ ts: e.ts, text: t, runId: e.run_id }] : [];
      }),
    });
  }

  // ---- Operational signals per day.
  const health = new Map(
    input.days.map((d) => [
      d.day,
      { day: d.day, failedRuns: 0, interruptedRuns: 0, droppedJobs: 0 },
    ]),
  );
  for (const r of db
    .prepare<[string, string], { started_at: string; kind: string; outcome: string | null }>(
      'SELECT started_at, kind, outcome FROM runs WHERE started_at >= ? AND started_at < ?',
    )
    .all(since, until)) {
    const h = health.get(dayOf(r.started_at));
    if (!h || r.outcome === null) continue;
    if (r.outcome === 'interrupted') h.interruptedRuns++;
    else if (r.kind !== 'chat' && !FINE.has(r.outcome)) h.failedRuns++;
  }
  for (const a of db
    .prepare<[string, string], { ts: string }>(
      "SELECT ts FROM activity_log_entries WHERE type = 'job_dropped' AND ts >= ? AND ts < ?",
    )
    .all(since, until)) {
    const h = health.get(dayOf(a.ts));
    if (h) h.droppedJobs++;
  }

  return {
    influence: {
      thoughtMeasuredSince: firstThought,
      nodesMeasuredSince: firstNodes,
      notesOpened: { chatRuns, runs: openedRuns.size, items },
      contextNodes,
    },
    lifecycle: {
      days: [...lifeDays.values()],
      openAge,
      openNeverResearched: input.openAtEnd.filter((n) => !researched.has(n.id)).length,
      researchOutcomes: [...outcomes.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
        .map(([outcome, runs]) => ({ outcome, runs })),
    },
    thoughtDays: input.days.map((d) => {
      const e = thoughtNodes.get(d.day);
      return { day: d.day, nodes: e?.nodes.size ?? 0, topics: e?.topics.size ?? 0 };
    }),
    opinions: opinions.sort((a, b) => {
      const last = (o: AnalysisOpinion): string =>
        o.majorChanges.at(-1)?.ts ?? o.history.at(-1)?.at ?? o.createdAt;
      return last(b).localeCompare(last(a));
    }),
    topicDays: input.days.map((d) => {
      const e = research.get(d.day);
      const top = e
        ? [...e.topics.entries()].sort((a, b) => b[1].runs - a[1].runs || (a[0] < b[0] ? -1 : 1))[0]
        : undefined;
      return {
        day: d.day,
        researchRuns: e?.runs ?? 0,
        selfRuns: e?.self ?? 0,
        top:
          e && top
            ? {
                topic: top[0],
                title: top[1].title,
                runs: top[1].runs,
                share: round3(top[1].runs / e.runs),
              }
            : null,
      };
    }),
    health: { days: [...health.values()] },
  };
}
