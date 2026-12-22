import type { Db } from '@yuki/memory';
import type { LaneNamer } from '@yuki/context';
import type { MindExposureItem, MindImpact } from './contracts.js';
import { z } from 'zod';
import { label, parse } from './mind-rows.js';

const idList = z.array(z.string());

const EXCERPT_CHARS = 160;
const CLOSEST = 5;

type ExposureRow = {
  run_id: string;
  ts: string;
  lane: string;
  visibility_json: string;
  thought_id: string | null;
  thought_similarity: number | null;
  finding_id: string | null;
  finding_similarity: number | null;
  node_ids_json: string | null;
};

/** The delivered replies of `[since, until)` built with the inner state, oldest first. */
export function mindExposures(
  db: Db,
  laneName: LaneNamer,
  since: string,
  until: string,
): MindExposureItem[] {
  return db
    .prepare<[string, string], ExposureRow>(
      'SELECT * FROM mind_exposure WHERE ts >= ? AND ts < ? ORDER BY ts, run_id',
    )
    .all(since, until)
    .map((r) => ({
      runId: r.run_id,
      ts: r.ts,
      lane: laneName(r.lane).name,
      thoughtId: r.thought_id,
      thoughtSimilarity: r.thought_similarity,
      findingId: r.finding_id,
      findingSimilarity: r.finding_similarity,
      nodeIds: r.node_ids_json === null ? null : parse(idList, r.node_ids_json, []),
      visibility: label(r.visibility_json),
    }));
}

const median = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const v = s.length % 2 === 1 ? s[mid] : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
  return v === undefined ? null : Math.round(v * 1000) / 1000;
};

const summary = (xs: readonly number[]): MindImpact['thought'] => ({
  measured: xs.length,
  median: median(xs),
  under30: xs.filter((x) => x < 0.3).length,
  under40: xs.filter((x) => x >= 0.3 && x < 0.4).length,
  under50: xs.filter((x) => x >= 0.4 && x < 0.5).length,
  atLeast50: xs.filter((x) => x >= 0.5).length,
});

const excerpt = (t: string): string => {
  const one = t.replace(/\s+/g, ' ').trim();
  return one.length > EXCERPT_CHARS ? `${one.slice(0, EXCERPT_CHARS)}…` : one;
};

/**
 * Whether her mind reaches her replies, from the recorded exposures: how many
 * replies carried a thought or a finding, the similarity of the reply to it,
 * and the closest few with the thought's excerpt (null once it was pruned).
 */
export function mindImpact(db: Db, exposures: readonly MindExposureItem[]): MindImpact {
  const thoughtText = db.prepare<[string], { text: string }>(
    'SELECT text FROM thoughts WHERE id = ?',
  );
  const nodeTitle = db.prepare<[string], { title: string }>(
    'SELECT title FROM mind_nodes WHERE id = ?',
  );
  const thoughtSims = exposures.flatMap((e) =>
    e.thoughtId !== null && e.thoughtSimilarity !== null ? [e.thoughtSimilarity] : [],
  );
  const findingSims = exposures.flatMap((e) =>
    e.findingId !== null && e.findingSimilarity !== null ? [e.findingSimilarity] : [],
  );
  const candidates = exposures.flatMap((e) => [
    ...(e.thoughtId !== null && e.thoughtSimilarity !== null
      ? [{ e, kind: 'thought' as const, id: e.thoughtId, similarity: e.thoughtSimilarity }]
      : []),
    ...(e.findingId !== null && e.findingSimilarity !== null
      ? [{ e, kind: 'finding' as const, id: e.findingId, similarity: e.findingSimilarity }]
      : []),
  ]);
  const closest = candidates
    .sort((a, b) => b.similarity - a.similarity || (a.e.ts < b.e.ts ? -1 : 1))
    .slice(0, CLOSEST)
    .map((c) => {
      const text = c.kind === 'thought' ? thoughtText.get(c.id)?.text : nodeTitle.get(c.id)?.title;
      return {
        runId: c.e.runId,
        ts: c.e.ts,
        lane: c.e.lane,
        kind: c.kind,
        similarity: c.similarity,
        excerpt: text !== undefined ? excerpt(text) : null,
        visibility: c.e.visibility,
      };
    });
  return {
    replies: exposures.length,
    withThought: exposures.filter((e) => e.thoughtId !== null).length,
    withFinding: exposures.filter((e) => e.findingId !== null).length,
    distinctThoughts: new Set(exposures.flatMap((e) => (e.thoughtId !== null ? [e.thoughtId] : [])))
      .size,
    thought: summary(thoughtSims),
    finding: summary(findingSims),
    closest,
  };
}
