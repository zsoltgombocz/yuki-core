import type { Db } from './db.js';

/*
 * Short labels of her mind's nodes: at most 32 characters, shown on the owner's Mind page so the
 * map never prints a cut-off sentence. A label is written by the label upkeep (a cheap model
 * names each node) and kept in the node's own row, so it has the node's visibility. A changed
 * title clears it (a trigger), and the upkeep names the node again.
 */

/** The longest label the Mind page shows. */
export const MIND_LABEL_MAX = 32;

/**
 * The node types the owner's Mind page shows (questions, findings, doings, promises,
 * opinions). Everything else (people, episodes, situations, content, asks, capabilities) is
 * never labelled: a label only pays for what is on the map.
 */
export const MIND_MAP_TYPES = [
  'curiosity',
  'fact',
  'spark',
  'result',
  'note',
  'project',
  'habit',
  'commitment',
  'deliverable',
  'opinion',
  'impression',
] as const;

/** One node that waits for its label. */
export type MindLabelTodo = {
  id: string;
  type: string;
  title: string;
  body: string;
  /** The node's visibility, as stored: nodes are labelled only with others of the same one. */
  visibility: string;
};

/** How far the labels are (`pending`: never tried; a node the model could not name is neither). */
export type MindLabelCounts = { shown: number; labelled: number; pending: number };

/** The short labels of mind nodes. */
export interface MindLabelStore {
  /**
   * Up to `limit` nodes of the map's types (not her built-in habits) without a label, the most
   * recently changed first.
   */
  pending(limit: number): MindLabelTodo[];
  /** Store a node's label; false when the node is gone or the label is not a valid one. */
  set(id: string, label: string): boolean;
  /**
   * The model gave no valid label for a node: mark it tried (an empty label), so the upkeep does
   * not pay for it again until its title changes. The page then derives a label from the title.
   */
  giveUp(id: string): void;
  /** How many shown nodes have a label, and how many wait. */
  counts(): MindLabelCounts;
}

const TYPES_SQL = MIND_MAP_TYPES.map((t) => `'${t}'`).join(', ');
/** Shown nodes: the map's types, her built-in habits left out. */
const SHOWN_SQL = `type IN (${TYPES_SQL}) AND NOT (type = 'habit' AND json_extract(data_json, '$.builtin') IS NOT NULL)`;

/**
 * A label as stored: one line, no surrounding quotes, at most {@link MIND_LABEL_MAX}
 * characters, not a cut-off sentence. Undefined when nothing valid is left.
 */
export function cleanMindLabel(raw: string): string | undefined {
  const one = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”‘’«»`]+|["'“”‘’«»`]+$/g, '')
    .trim();
  if (one === '' || one.length > MIND_LABEL_MAX) return undefined;
  if (/(\.\.\.|…)$/.test(one)) return undefined;
  return one;
}

/** The label store over the `mind_nodes.short_label` column. */
export function createMindLabelStore(db: Db): MindLabelStore {
  return {
    pending(limit) {
      return db
        .prepare<
          [number],
          { id: string; type: string; title: string; body: string; visibility_json: string }
        >(
          `SELECT id, type, title, body, visibility_json FROM mind_nodes
           WHERE short_label IS NULL AND ${SHOWN_SQL}
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(Math.max(0, Math.floor(limit)))
        .map((r) => ({
          id: r.id,
          type: r.type,
          title: r.title,
          body: r.body,
          visibility: r.visibility_json,
        }));
    },
    set(id, label) {
      const clean = cleanMindLabel(label);
      if (clean === undefined) return false;
      return (
        db.prepare('UPDATE mind_nodes SET short_label = ? WHERE id = ?').run(clean, id).changes > 0
      );
    },
    giveUp(id) {
      db.prepare("UPDATE mind_nodes SET short_label = '' WHERE id = ? AND short_label IS NULL").run(
        id,
      );
    },
    counts() {
      const r = db
        .prepare<[], { shown: number; labelled: number | null; pending: number | null }>(
          `SELECT COUNT(*) AS shown,
                  SUM(CASE WHEN short_label IS NOT NULL AND trim(short_label) != '' THEN 1 ELSE 0 END) AS labelled,
                  SUM(CASE WHEN short_label IS NULL THEN 1 ELSE 0 END) AS pending
           FROM mind_nodes WHERE ${SHOWN_SQL}`,
        )
        .get();
      return { shown: r?.shown ?? 0, labelled: r?.labelled ?? 0, pending: r?.pending ?? 0 };
    },
  };
}
