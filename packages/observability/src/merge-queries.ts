import type { Db } from '@yuki/memory';
import type { MergeList } from './contracts.js';
import { label } from './mind-rows.js';

type Row = {
  id: string;
  created_at: string;
  kind: string;
  similarity: number;
  status: 'open' | 'applied' | 'rejected' | 'stale';
  decided_at: string | null;
  visibility_json: string;
  target_id: string;
  source_id: string;
};

/**
 * The weekly merge proposals for the owner's API, newest first, each with
 * both entries as they are now (the owner sees every compartment, labelled).
 */
export function listMerges(
  db: Db,
  q: {
    status?: 'open' | 'applied' | 'rejected' | 'stale' | 'all' | undefined;
    limit?: number | undefined;
  },
): MergeList {
  const status = q.status ?? 'open';
  const rows = db
    .prepare<(string | number)[], Row>(
      `SELECT * FROM merge_proposals ${status === 'all' ? '' : 'WHERE status = ?'} ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(...(status === 'all' ? [] : [status]), q.limit ?? 100);
  const entry = db.prepare<[string], { id: string; content: string; status: string }>(
    'SELECT id, content, status FROM memories WHERE id = ?',
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      kind: r.kind,
      similarity: r.similarity,
      status: r.status,
      decidedAt: r.decided_at,
      visibility: label(r.visibility_json),
      target: entry.get(r.target_id) ?? null,
      source: entry.get(r.source_id) ?? null,
    })),
  };
}
