import type { PersonId } from '@yuki/kernel';
import type { Db } from './db.js';

/** A mind node a forget request would remove: id and type only, never content. */
export type MindForgetCandidate = { id: string; type: string; legacyRef: string | null };

/** Who asks to forget which mind nodes. */
export type MindForgetRequest = {
  /** The person asking. Only the owner (in their own DM) may forget nodes about others. */
  requester: PersonId;
  isOwner: boolean;
  ids?: readonly string[];
  /** An FTS5 query (already made safe). */
  match?: string;
  limit?: number;
};

/** What a mind purge removed and scrubbed. */
export type MindPurgeResult = {
  /** Node ids removed with their events, links, people, references and vectors. */
  nodes: string[];
  /** Thoughts and step thoughts whose text was replaced. */
  thoughts: number;
  steps: number;
  /** Old memory entries purged with the nodes that mirrored them (id and kind). */
  memories: { id: string; kind: string }[];
};

/**
 * Node types a forget request never removes: a person's anchor holds only an
 * id, an ability holds names and codes, and a content item lives on the
 * owner's desk with its versions.
 */
export const MIND_FORGET_KEPT_TYPES = ['person', 'capability', 'content'] as const;
const KEPT_TYPES = MIND_FORGET_KEPT_TYPES;

/** Titles shorter than this are not used to find derived text (too many false hits). */
const MIN_TITLE_MATCH = 8;

/**
 * Mind nodes a forget request covers. Someone other than the owner reaches
 * only nodes about them: the node's person, or any role in its people
 * (about, owed to, from, meant for). Ids, types and the legacy row only.
 */
export function mindForgetCandidates(db: Db, req: MindForgetRequest): MindForgetCandidate[] {
  const limit = req.limit ?? 20;
  const where: string[] = [`n.type NOT IN (${KEPT_TYPES.map(() => '?').join(',')})`];
  const params: unknown[] = [...KEPT_TYPES];
  if (!req.isOwner) {
    where.push(
      '(n.person_id = ? OR EXISTS (SELECT 1 FROM mind_node_people p WHERE p.node_id = n.id AND p.person_id = ?))',
    );
    params.push(req.requester, req.requester);
  }
  if (req.ids !== undefined) {
    if (req.ids.length === 0) return [];
    where.push(`n.id IN (${req.ids.map(() => '?').join(',')})`);
    params.push(...req.ids);
  }
  type Row = { id: string; type: string; legacy_ref: string | null };
  let rows: Row[];
  if (req.match !== undefined) {
    rows = db
      .prepare<unknown[], Row>(
        `SELECT n.id, n.type, n.legacy_ref FROM mind_nodes_fts f JOIN mind_nodes n ON n.id = f.node_id
         WHERE mind_nodes_fts MATCH ? AND ${where.join(' AND ')} ORDER BY bm25(mind_nodes_fts) ASC LIMIT ?`,
      )
      .all(req.match, ...params, limit);
  } else if (req.ids !== undefined) {
    rows = db
      .prepare<unknown[], Row>(
        `SELECT n.id, n.type, n.legacy_ref FROM mind_nodes n WHERE ${where.join(' AND ')} ORDER BY n.created_at LIMIT ?`,
      )
      .all(...params, limit);
  } else {
    return [];
  }
  return rows.map((r) => ({ id: r.id, type: r.type, legacyRef: r.legacy_ref }));
}

/**
 * Remove mind nodes for good, like a forgotten mirrored row (events, links,
 * people, references, vectors, the full-text index through its trigger), and
 * scrub the text derived from them: her thoughts and the loop's step
 * thoughts that name a removed node, or quote its title, are replaced by
 * `marker`. Runs inside the caller's transaction or its own.
 */
export function purgeMindNodes(db: Db, ids: readonly string[], marker: string): MindPurgeResult {
  const out: MindPurgeResult = { nodes: [], thoughts: 0, steps: 0, memories: [] };
  const unique = [...new Set(ids)];
  if (unique.length === 0) return out;
  db.transaction(() => {
    const getTitle = db.prepare<[string], { title: string }>(
      'SELECT title FROM mind_nodes WHERE id = ?',
    );
    for (const id of unique) {
      const row = getTitle.get(id);
      if (!row) continue;
      const title = row.title.trim();
      // SQLite's lower() folds ASCII only: compare folded both ways.
      const titleMatch = title.length >= MIN_TITLE_MATCH ? asciiLower(title) : null;
      const idPattern = `%"${id.replace(/[%_\\]/g, (c) => `\\${c}`)}"%`;
      // Derived text first (it is found through the node).
      const thoughtIds = db
        .prepare<[string, string, string | null, string | null], { id: string }>(
          `SELECT id FROM thoughts WHERE text != ? AND (
             EXISTS (SELECT 1 FROM json_each(node_ids_json) j WHERE j.value = ?)
             OR (? IS NOT NULL AND instr(lower(text), ?) > 0))`,
        )
        .all(marker, id, titleMatch, titleMatch)
        .map((r) => r.id);
      for (const t of thoughtIds) {
        db.prepare('UPDATE thoughts SET text = ? WHERE id = ?').run(marker, t);
        db.prepare("DELETE FROM mind_vectors WHERE item_kind = 'thought' AND item_id = ?").run(t);
      }
      out.thoughts += thoughtIds.length;
      out.steps += db
        .prepare(
          `UPDATE mind_steps SET thought = ? WHERE thought IS NOT NULL AND thought != ? AND (
             node_id = ? OR working_set_json LIKE ? ESCAPE '\\' OR actions_json LIKE ? ESCAPE '\\'
             OR (? IS NOT NULL AND instr(lower(thought), ?) > 0))`,
        )
        .run(marker, marker, id, idPattern, idPattern, titleMatch, titleMatch).changes;
      // The node and everything hanging on it.
      db.prepare('DELETE FROM mind_events WHERE node_id = ?').run(id);
      db.prepare('DELETE FROM mind_edges WHERE from_id = ? OR to_id = ?').run(id, id);
      db.prepare('DELETE FROM mind_node_people WHERE node_id = ?').run(id);
      db.prepare('DELETE FROM mind_refs WHERE node_id = ?').run(id);
      db.prepare('DELETE FROM mind_node_vectors WHERE node_id = ?').run(id);
      db.prepare('DELETE FROM brain_migrated WHERE node_id = ?').run(id);
      db.prepare('UPDATE mind_nodes SET ground_id = NULL WHERE ground_id = ?').run(id);
      db.prepare('DELETE FROM mind_nodes WHERE id = ?').run(id);
      out.nodes.push(id);
    }
  })();
  return out;
}

/** Lower-case ASCII letters only, as SQLite's lower() does. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}
