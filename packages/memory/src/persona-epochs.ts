import type { Clock, IdGenerator } from '@yuki/kernel';
import type { Db } from './db.js';
import { phaseOf, type MindNodeType } from './mind-v2.js';
import type { MemoryKind } from './memories.js';

/** A persona epoch: from `startedAt` on, a new persona speaks. */
export type PersonaEpoch = {
  id: string;
  startedAt: string;
  /** The persona's name when it started. */
  name: string;
  /** Where the old notes went, relative to the workspace; null when there were none. */
  notesArchive: string | null;
  revertedAt: string | null;
};

/**
 * The old persona's own memories that a new epoch archives: what she found out
 * about herself, her journal, lessons, notes, lore, day log, and her own
 * curiosities (those about nobody in particular). Person facts, threads,
 * promises, episodes, segment summaries and curiosities about a person stay.
 */
export const EPOCH_ARCHIVED_KINDS: readonly MemoryKind[] = [
  'self',
  'journal',
  'lesson',
  'note',
  'lore',
  'today',
  'curiosity',
];

/** What starting or reverting an epoch changed. */
export type EpochCounts = { memories: number; shares: number };

/** Persona epochs and the items each one archived. Holds no memory content. */
export interface PersonaEpochRepository {
  /** The newest epoch that is not reverted. */
  active(): PersonaEpoch | undefined;
  /** Every epoch, newest first. */
  list(): PersonaEpoch[];
  /**
   * Start an epoch now, in one transaction: archive the old persona's own
   * memories ({@link EPOCH_ARCHIVED_KINDS}, open or done) and expire the share
   * pool items not used yet, recording each one's previous state.
   */
  start(input: { name: string; notesArchive: string | null }): {
    epoch: PersonaEpoch;
    counts: EpochCounts;
  };
  /**
   * Revert the active epoch, in one transaction: restore every item it
   * archived that is still as the epoch left it, and mark it reverted. An item
   * changed since (edited, deleted) is left as it is.
   */
  revert(id: string): EpochCounts | undefined;
}

type Row = {
  id: string;
  started_at: string;
  name: string;
  notes_archive: string | null;
  reverted_at: string | null;
};

const toEpoch = (r: Row): PersonaEpoch => ({
  id: r.id,
  startedAt: r.started_at,
  name: r.name,
  notesArchive: r.notes_archive,
  revertedAt: r.reverted_at,
});

/** Create the SQLite {@link PersonaEpochRepository}. */
export function createPersonaEpochRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): PersonaEpochRepository {
  const kinds = EPOCH_ARCHIVED_KINDS.filter((k) => k !== 'curiosity');
  const ownMemories = db.prepare<string[], { id: string; status: string }>(
    `SELECT id, status FROM memories WHERE status IN ('open', 'done') AND (kind IN (${kinds
      .map(() => '?')
      .join(',')}) OR (kind = 'curiosity' AND person_id IS NULL))`,
  );
  return {
    active() {
      const r = db
        .prepare<[], Row>(
          'SELECT * FROM persona_epochs WHERE reverted_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
        )
        .get();
      return r ? toEpoch(r) : undefined;
    },
    list: () =>
      db
        .prepare<[], Row>('SELECT * FROM persona_epochs ORDER BY started_at DESC, rowid DESC')
        .all()
        .map(toEpoch),
    start(input) {
      return db.transaction(() => {
        const now = deps.clock.now().toISOString();
        const id = deps.ids();
        db.prepare(
          'INSERT INTO persona_epochs (id, started_at, name, notes_archive) VALUES (?, ?, ?, ?)',
        ).run(id, now, input.name, input.notesArchive);
        const item = db.prepare(
          'INSERT INTO persona_epoch_items (epoch_id, kind, item_id, prev) VALUES (?, ?, ?, ?)',
        );
        const archive = db.prepare(
          "UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?",
        );
        const mems = ownMemories.all(...kinds);
        for (const m of mems) {
          item.run(id, 'memory', m.id, m.status);
          archive.run(now, m.id);
        }
        // Her own inner life goes too, except curiosities about a person (they belong to that
        // person's thread). Content items (the owner's work queue), what concerns people
        // (commitments, work, situations, facts, asks, anchors), nodes that mirror an old
        // row (they follow that row) and built-in habits (the core's own routines, never
        // made again once archived) stay.
        const nodes = db
          .prepare<[], { id: string; status: string; visibility_json: string }>(
            `SELECT id, status, visibility_json FROM mind_nodes WHERE status <> 'archived'
               AND type IN ('curiosity', 'opinion', 'project', 'habit', 'spark', 'note', 'result')
               AND legacy_ref IS NULL AND NOT (type = 'curiosity' AND person_id IS NOT NULL)
               AND NOT (type = 'habit' AND origin = 'builtin')`,
          )
          .all();
        const mindItem = db.prepare(
          'INSERT INTO persona_epoch_mind (epoch_id, node_id, prev) VALUES (?, ?, ?)',
        );
        const mindArchive = db.prepare(
          "UPDATE mind_nodes SET status = 'archived', phase = 'closed', updated_at = ? WHERE id = ?",
        );
        const mindEvent = db.prepare(
          "INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, 'status', ?, NULL, ?)",
        );
        for (const n of nodes) {
          mindItem.run(id, n.id, n.status);
          mindArchive.run(now, n.id);
          mindEvent.run(
            now,
            Date.parse(now),
            n.id,
            JSON.stringify({
              status: 'archived',
              prev: { status: n.status },
              reason: 'persona epoch',
            }),
            n.visibility_json,
          );
        }
        const shares = db
          .prepare<[string], { id: string; expires_at: string }>(
            'SELECT id, expires_at FROM share_pool WHERE used_at IS NULL AND expires_at > ?',
          )
          .all(now);
        const expire = db.prepare('UPDATE share_pool SET expires_at = ? WHERE id = ?');
        for (const sh of shares) {
          item.run(id, 'share', sh.id, sh.expires_at);
          expire.run(now, sh.id);
        }
        return {
          epoch: {
            id,
            startedAt: now,
            name: input.name,
            notesArchive: input.notesArchive,
            revertedAt: null,
          },
          counts: { memories: mems.length + nodes.length, shares: shares.length },
        };
      })();
    },
    revert(id) {
      return db.transaction(() => {
        const epoch = db
          .prepare<[string], Row>(
            'SELECT * FROM persona_epochs WHERE id = ? AND reverted_at IS NULL',
          )
          .get(id);
        if (!epoch) return undefined;
        const items = db
          .prepare<[string], { kind: string; item_id: string; prev: string }>(
            'SELECT kind, item_id, prev FROM persona_epoch_items WHERE epoch_id = ?',
          )
          .all(id);
        const now = deps.clock.now().toISOString();
        let memories = 0;
        let shares = 0;
        for (const it of items) {
          if (it.kind === 'memory') {
            memories += db
              .prepare(
                "UPDATE memories SET status = ?, updated_at = ? WHERE id = ? AND status = 'archived' AND updated_at = ?",
              )
              .run(it.prev, now, it.item_id, epoch.started_at).changes;
          } else {
            shares += db
              .prepare(
                'UPDATE share_pool SET expires_at = ? WHERE id = ? AND used_at IS NULL AND expires_at = ?',
              )
              .run(it.prev, it.item_id, epoch.started_at).changes;
          }
        }
        const mind = db
          .prepare<[string], { node_id: string; prev: string }>(
            'SELECT node_id, prev FROM persona_epoch_mind WHERE epoch_id = ?',
          )
          .all(id);
        for (const m of mind) {
          const changed = db
            .prepare(
              "UPDATE mind_nodes SET status = ?, updated_at = ? WHERE id = ? AND status = 'archived' AND updated_at = ?",
            )
            .run(m.prev, now, m.node_id, epoch.started_at).changes;
          if (changed > 0) {
            const t = db
              .prepare<[string], { type: MindNodeType }>('SELECT type FROM mind_nodes WHERE id = ?')
              .get(m.node_id);
            if (t)
              db.prepare('UPDATE mind_nodes SET phase = ? WHERE id = ?').run(
                phaseOf(t.type, m.prev),
                m.node_id,
              );
          }
          if (changed > 0)
            db.prepare(
              "INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) SELECT ?, ?, id, 'status', ?, NULL, visibility_json FROM mind_nodes WHERE id = ?",
            ).run(
              now,
              Date.parse(now),
              JSON.stringify({
                status: m.prev,
                prev: { status: 'archived' },
                reason: 'persona epoch reverted',
              }),
              m.node_id,
            );
          memories += changed;
        }
        db.prepare('UPDATE persona_epochs SET reverted_at = ? WHERE id = ?').run(now, id);
        return { memories, shares };
      })();
    },
  };
}
