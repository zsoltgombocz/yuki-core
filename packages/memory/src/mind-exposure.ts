import type { Clock } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { z } from 'zod';
import { parseJsonColumn } from './json.js';

/**
 * One delivered reply built with the inner state: which thought and which
 * finding of her mind it carried (null when none was shown) and the cosine
 * similarity of the reply to each (null without semantic recall).
 */
export type MindExposure = {
  runId: string;
  ts: string;
  lane: string;
  visibility: Visibility;
  thoughtId: string | null;
  thoughtSimilarity: number | null;
  findingId: string | null;
  findingSimilarity: number | null;
  /**
   * The mind nodes whose content reached the context (the finding, the nodes the
   * shown thought was about); null on rows recorded before this was kept.
   */
  nodeIds: string[] | null;
};

/** Records of what of the mind reached her replies, for measuring its effect. */
export interface MindExposureStore {
  /** Record one reply (a second record of the same run replaces the first). */
  record(e: Omit<MindExposure, 'ts' | 'nodeIds'> & { ts?: string; nodeIds?: string[] }): void;
  /** Rows with `fromIso <= ts < toIso`, oldest first. Operator reads only. */
  between(fromIso: string, toIso: string): MindExposure[];
  /** Delete rows older than `beforeIso`; returns how many. */
  prune(beforeIso: string): number;
}

type Row = {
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

const nodeIdsSchema = z.array(z.string());

/** Create the {@link MindExposureStore}. */
export function createMindExposureStore(db: Db, deps: { clock: Clock }): MindExposureStore {
  const toExposure = (r: Row): MindExposure => ({
    runId: r.run_id,
    ts: r.ts,
    lane: r.lane,
    visibility: parseJsonColumn(
      visibilitySchema,
      r.visibility_json,
      'mind_exposure.visibility_json',
    ),
    thoughtId: r.thought_id,
    thoughtSimilarity: r.thought_similarity,
    findingId: r.finding_id,
    findingSimilarity: r.finding_similarity,
    nodeIds:
      r.node_ids_json === null
        ? null
        : parseJsonColumn(nodeIdsSchema, r.node_ids_json, 'mind_exposure.node_ids_json'),
  });
  return {
    record(e) {
      db.prepare(
        `INSERT OR REPLACE INTO mind_exposure
           (run_id, ts, lane, visibility_json, thought_id, thought_similarity, finding_id, finding_similarity, node_ids_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        e.runId,
        e.ts ?? deps.clock.now().toISOString(),
        e.lane,
        JSON.stringify(e.visibility),
        e.thoughtId,
        e.thoughtSimilarity,
        e.findingId,
        e.findingSimilarity,
        JSON.stringify(e.nodeIds ?? []),
      );
    },
    between(fromIso, toIso) {
      return db
        .prepare<[string, string], Row>(
          'SELECT * FROM mind_exposure WHERE ts >= ? AND ts < ? ORDER BY ts, run_id',
        )
        .all(fromIso, toIso)
        .map(toExposure);
    },
    prune(beforeIso) {
      return db.prepare('DELETE FROM mind_exposure WHERE ts < ?').run(beforeIso).changes;
    },
  };
}
