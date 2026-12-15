import type { Clock, IdGenerator } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import { parseJsonColumn } from './json.js';
import type { Db } from './db.js';

/** A proposed near-duplicate merge (`merge_mode: propose`). Ids only, no content. */
export type MergeProposal = {
  id: string;
  createdAt: string;
  kind: string;
  targetId: string;
  sourceId: string;
  similarity: number;
  /** The label both entries carry (the compartment to apply the merge in). */
  visibility: Visibility;
  status: 'open' | 'applied' | 'rejected' | 'stale';
  decidedAt: string | null;
};

/** The `merge_proposals` table (migration 0009). */
export interface MergeProposalRepository {
  /**
   * Propose merging `sourceId` into `targetId`. A pair that was ever proposed
   * (in either order) is not proposed again; returns the new proposal or undefined.
   */
  propose(input: {
    kind: string;
    targetId: string;
    sourceId: string;
    similarity: number;
    visibility: Visibility;
  }): MergeProposal | undefined;
  list(status?: MergeProposal['status']): MergeProposal[];
  get(id: string): MergeProposal | undefined;
  decide(id: string, status: 'applied' | 'rejected' | 'stale'): void;
}

type Row = {
  id: string;
  created_at: string;
  kind: string;
  target_id: string;
  source_id: string;
  similarity: number;
  visibility_json: string;
  status: MergeProposal['status'];
  decided_at: string | null;
};

const toProposal = (r: Row): MergeProposal => ({
  id: r.id,
  createdAt: r.created_at,
  kind: r.kind,
  targetId: r.target_id,
  sourceId: r.source_id,
  similarity: r.similarity,
  visibility: parseJsonColumn(visibilitySchema, r.visibility_json, `merge_proposals(${r.id})`),
  status: r.status,
  decidedAt: r.decided_at,
});

/** Create the SQLite {@link MergeProposalRepository}. */
export function createMergeProposalRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): MergeProposalRepository {
  return {
    propose(input) {
      const known = db
        .prepare<[string, string, string, string], { id: string }>(
          `SELECT id FROM merge_proposals
           WHERE (target_id = ? AND source_id = ?) OR (target_id = ? AND source_id = ?)`,
        )
        .get(input.targetId, input.sourceId, input.sourceId, input.targetId);
      if (known) return undefined;
      const row: Row = {
        id: deps.ids(),
        created_at: deps.clock.now().toISOString(),
        kind: input.kind,
        target_id: input.targetId,
        source_id: input.sourceId,
        similarity: Math.round(input.similarity * 1000) / 1000,
        visibility_json: JSON.stringify(input.visibility),
        status: 'open',
        decided_at: null,
      };
      db.prepare(
        `INSERT INTO merge_proposals (id, created_at, kind, target_id, source_id, similarity, visibility_json, status, decided_at)
         VALUES (@id, @created_at, @kind, @target_id, @source_id, @similarity, @visibility_json, @status, @decided_at)`,
      ).run(row);
      return toProposal(row);
    },
    list(status) {
      const rows =
        status === undefined
          ? db.prepare<[], Row>('SELECT * FROM merge_proposals ORDER BY created_at, id').all()
          : db
              .prepare<[string], Row>(
                'SELECT * FROM merge_proposals WHERE status = ? ORDER BY created_at, id',
              )
              .all(status);
      return rows.map(toProposal);
    },
    get(id) {
      const r = db.prepare<[string], Row>('SELECT * FROM merge_proposals WHERE id = ?').get(id);
      return r ? toProposal(r) : undefined;
    },
    decide(id, status) {
      db.prepare('UPDATE merge_proposals SET status = ?, decided_at = ? WHERE id = ?').run(
        status,
        deps.clock.now().toISOString(),
        id,
      );
    },
  };
}
