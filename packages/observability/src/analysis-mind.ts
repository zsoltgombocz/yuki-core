import { localDayKey } from '@yuki/kernel';
import {
  cosine,
  readInfluenceLabels,
  readMindVectors,
  type Db,
  type InfluenceKind,
} from '@yuki/memory';
import type { LaneNamer } from '@yuki/context';
import { aboutOf, opinionHistory, topicOf } from '@yuki/slowloop';
import { z } from 'zod';
import type {
  Analysis,
  AnalysisLifecycle,
  AnalysisOpinion,
  InfluenceCandidate,
} from './contracts.js';
import { label, parse, record, type NodeRow } from './mind-rows.js';

/** The parts of an analysis about where her mind goes and what reaches her replies. */
export type MindSections = Pick<
  Analysis,
  'influence' | 'lifecycle' | 'thoughtDays' | 'development' | 'opinions' | 'topicDays' | 'health'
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

  const measuring = analyseCandidates(input, dayOf);
  return {
    influence: {
      thoughtMeasuredSince: firstThought,
      nodesMeasuredSince: firstNodes,
      notesOpened: { chatRuns, runs: openedRuns.size, items },
      contextNodes,
      ...measuring.influence,
    },
    development: measuring.development,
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

/** Candidates kept per kind (by similarity; labelled ones in the range are added). */
const CANDIDATES = 20;
/** Earlier thoughts a thought is compared with. */
const EARLIER = 50;
/** Related, not a repeat: the similarity band of a developing thought. */
const DEVELOP_MIN = 0.6;
const DEVELOP_MAX = 0.85;
const EXCERPT = 160;
const BANDS = ['under30', 'under40', 'under50', 'atLeast50'] as const;

const excerptOf = (t: string): string => {
  const one = t.replace(/\s+/g, ' ').trim();
  return one.length > EXCERPT ? `${one.slice(0, EXCERPT - 1)}…` : one;
};
const bandOf = (x: number): (typeof BANDS)[number] =>
  x < 0.3 ? 'under30' : x < 0.4 ? 'under40' : x < 0.5 ? 'under50' : 'atLeast50';
const round = (n: number, d: number): number => Math.round(n * 10 ** d) / 10 ** d;

/**
 * The measuring built on vectors and the owner's labels: candidates of replies
 * that may have used a finding, a thought or an opinion (heuristic, kinds kept
 * apart), thoughts that may build on earlier ones, the labels per kind, how
 * reliable each similarity band has been against `uses`, and what the
 * measuring cost per day. Nothing here is called influence except `uses`.
 */
function analyseCandidates(
  input: MindSectionsInput,
  dayOf: (ts: string) => string,
): {
  influence: Pick<
    Analysis['influence'],
    'vectorsSince' | 'candidates' | 'labels' | 'reliability' | 'vectorCost'
  >;
  development: Analysis['development'];
} {
  const { db, since, until } = input;
  const labels = readInfluenceLabels(db);
  const labelOf = new Map(labels.map((l) => [`${l.kind}|${l.runId}|${l.itemId}`, l.label]));
  const firstVector = db
    .prepare<[], { ms: number | null }>(
      "SELECT min(updated_ms) AS ms FROM mind_vectors WHERE item_kind IN ('thought', 'opinion')",
    )
    .get()?.ms;

  // Replies of the range with what of her mind they carried.
  const exposures = db
    .prepare<
      [string, string],
      {
        run_id: string;
        ts: string;
        lane: string;
        visibility_json: string;
        thought_id: string | null;
        thought_similarity: number | null;
        finding_id: string | null;
        finding_similarity: number | null;
      }
    >('SELECT * FROM mind_exposure WHERE ts >= ? AND ts < ? ORDER BY ts, run_id')
    .all(since, until);
  const thoughtText = db.prepare<[string], { text: string; visibility_json: string }>(
    'SELECT text, visibility_json FROM thoughts WHERE id = ?',
  );
  const pick = (all: InfluenceCandidate[]): InfluenceCandidate[] => {
    const top = [...all].sort((a, b) => b.similarity - a.similarity).slice(0, CANDIDATES);
    const shown = new Set(top.map((c) => `${c.runId}|${c.itemId}`));
    const labelled = all.filter((c) => c.label !== null && !shown.has(`${c.runId}|${c.itemId}`));
    return [...top, ...labelled];
  };
  const candidate = (
    kind: InfluenceKind,
    e: (typeof exposures)[number],
    itemId: string,
    nodeId: string | null,
    excerpt: string | null,
    sim: number,
  ): InfluenceCandidate => ({
    runId: e.run_id,
    ts: e.ts,
    lane: input.laneName(e.lane).name,
    itemId,
    nodeId,
    excerpt,
    similarity: round(sim, 3),
    visibility: label(e.visibility_json),
    label: labelOf.get(`${kind}|${e.run_id}|${itemId}`) ?? null,
  });
  const findings: InfluenceCandidate[] = [];
  const thoughts: InfluenceCandidate[] = [];
  for (const e of exposures) {
    if (e.finding_id !== null && e.finding_similarity !== null) {
      const n = input.node(e.finding_id);
      const data = n ? parse(record, n.data_json, {}) : {};
      const text = typeof data.answer === 'string' ? data.answer : (n?.title ?? null);
      findings.push(
        candidate(
          'finding',
          e,
          e.finding_id,
          e.finding_id,
          text === null ? null : excerptOf(text),
          e.finding_similarity,
        ),
      );
    }
    if (e.thought_id !== null && e.thought_similarity !== null) {
      const t = thoughtText.get(e.thought_id);
      thoughts.push(
        candidate(
          'thought',
          e,
          e.thought_id,
          null,
          t ? excerptOf(t.text) : null,
          e.thought_similarity,
        ),
      );
    }
  }

  // Opinion echo: each reply against the closest opinion statement made before it.
  const opinions: InfluenceCandidate[] = [];
  const statements = [...readMindVectors(db, 'opinion').entries()].map(([id, v]) => {
    const at = id.slice(id.lastIndexOf('@') + 1);
    return { id, nodeId: id.slice(0, id.lastIndexOf('@')), at, v };
  });
  if (statements.length > 0) {
    const replies = readMindVectors(
      db,
      'reply',
      exposures.map((e) => e.run_id),
    );
    const statementText = (nodeId: string, at: string): string | null => {
      const n = input.node(nodeId);
      if (!n) return null;
      const hist = opinionHistory({ data: parse(record, n.data_json, {}) });
      return hist.find((h) => h.at === at)?.statement ?? n.title;
    };
    for (const e of exposures) {
      const rv = replies.get(e.run_id);
      if (!rv) continue;
      let best: { s: (typeof statements)[number]; sim: number } | undefined;
      for (const st of statements) {
        if (st.at >= e.ts) continue;
        const sim = cosine(rv, st.v);
        if (!best || sim > best.sim) best = { s: st, sim };
      }
      if (best) {
        const text = statementText(best.s.nodeId, best.s.at);
        opinions.push(
          candidate(
            'opinion',
            e,
            best.s.id,
            best.s.nodeId,
            text === null ? null : excerptOf(text),
            best.sim,
          ),
        );
      }
    }
  }

  // Thought development: a thought of the range against the earlier thoughts with vectors.
  const rangeThoughts = db
    .prepare<
      [string, string],
      {
        id: string;
        ts: string;
        ts_ms: number;
        text: string;
        node_ids_json: string;
        visibility_json: string;
      }
    >(
      'SELECT id, ts, ts_ms, text, node_ids_json, visibility_json FROM thoughts WHERE ts >= ? AND ts < ? ORDER BY ts_ms, id',
    )
    .all(since, until);
  const earlierOf = db.prepare<
    [number, number],
    { id: string; ts: string; text: string; node_ids_json: string }
  >(
    'SELECT id, ts, text, node_ids_json FROM thoughts WHERE ts_ms < ? ORDER BY ts_ms DESC, id DESC LIMIT ?',
  );
  const thoughtVectors = readMindVectors(db, 'thought');
  let measured = 0;
  const develop: Analysis['development']['items'] = [];
  const nodeIds = z.array(z.string());
  for (const t of rangeThoughts) {
    const v = thoughtVectors.get(t.id);
    if (!v) continue;
    measured++;
    let best:
      | { e: { id: string; ts: string; text: string; node_ids_json: string }; sim: number }
      | undefined;
    for (const e of earlierOf.all(t.ts_ms, EARLIER)) {
      const ev = thoughtVectors.get(e.id);
      if (!ev) continue;
      const sim = cosine(v, ev);
      if (sim >= DEVELOP_MIN && sim < DEVELOP_MAX && (!best || sim > best.sim)) best = { e, sim };
    }
    if (!best) continue;
    const mine = new Set(parse(nodeIds, t.node_ids_json, []));
    const shared = parse(nodeIds, best.e.node_ids_json, []).filter((id) => mine.has(id)).length;
    develop.push({
      thoughtId: t.id,
      ts: t.ts,
      excerpt: excerptOf(t.text),
      earlierId: best.e.id,
      earlierTs: best.e.ts,
      earlierExcerpt: excerptOf(best.e.text),
      similarity: round(best.sim, 3),
      sharedNodes: shared,
      visibility: label(t.visibility_json),
    });
  }

  // Labels per kind, and each similarity band's record against `uses`.
  const counts: Analysis['influence']['labels'] = {
    finding: { uses: 0, no: 0, unsure: 0 },
    thought: { uses: 0, no: 0, unsure: 0 },
    opinion: { uses: 0, no: 0, unsure: 0 },
  };
  const bands = new Map<string, { uses: number; no: number; unsure: number }>();
  for (const l of labels) {
    counts[l.kind][l.label]++;
    if (l.similarity === null) continue;
    const key = `${l.kind}|${bandOf(l.similarity)}`;
    const b = bands.get(key) ?? { uses: 0, no: 0, unsure: 0 };
    b[l.label]++;
    bands.set(key, b);
  }
  const reliability: Analysis['influence']['reliability'] = [];
  for (const kind of ['finding', 'thought', 'opinion'] as const)
    for (const band of BANDS) {
      const b = bands.get(`${kind}|${band}`) ?? { uses: 0, no: 0, unsure: 0 };
      reliability.push({
        kind,
        band,
        ...b,
        precision: b.uses + b.no > 0 ? round(b.uses / (b.uses + b.no), 3) : null,
      });
    }

  // What the measuring cost per day.
  const cost = new Map(
    input.days.map((d) => [d.day, { day: d.day, mindVectorsUsd: 0, mindImpactUsd: 0, calls: 0 }]),
  );
  for (const c of db
    .prepare<[number, number], { ts: string; purpose: string; cost_usd: number }>(
      "SELECT ts, purpose, cost_usd FROM llm_calls WHERE purpose IN ('mind_vectors', 'mind_impact') AND ts_ms >= ? AND ts_ms < ?",
    )
    .all(Date.parse(since), Date.parse(until))) {
    const d = cost.get(dayOf(c.ts));
    if (!d) continue;
    if (c.purpose === 'mind_vectors') d.mindVectorsUsd += c.cost_usd;
    else d.mindImpactUsd += c.cost_usd;
    d.calls++;
  }

  return {
    influence: {
      vectorsSince:
        firstVector === null || firstVector === undefined
          ? null
          : new Date(firstVector).toISOString(),
      candidates: {
        finding: pick(findings),
        thought: pick(thoughts),
        opinion: pick(opinions),
      },
      labels: counts,
      reliability,
      vectorCost: [...cost.values()].map((d) => ({
        ...d,
        mindVectorsUsd: round(d.mindVectorsUsd, 6),
        mindImpactUsd: round(d.mindImpactUsd, 6),
      })),
    },
    development: {
      measured,
      items: develop.sort((a, b) => b.similarity - a.similarity).slice(0, CANDIDATES),
    },
  };
}
