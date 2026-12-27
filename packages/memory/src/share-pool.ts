import type { Clock, IdGenerator, PersonId } from '@yuki/kernel';
import { visibilitySchema, type Visibility } from '@yuki/events';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';
import { canSee, privateTo } from './visibility.js';

/** Something roaming found for a particular person. */
export type ShareItem = {
  id: string;
  personId: PersonId;
  item: string;
  why: string;
  url: string | null;
  visibility: Visibility;
  runId: string | null;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
};

/** Input of {@link SharePoolRepository.add}. */
export type NewShareItem = {
  personId: PersonId;
  item: string;
  why: string;
  url?: string;
  /** The run's taint when it was added. */
  visibility: Visibility;
  runId?: string;
  /** Days until it expires. */
  days: number;
};

/** The per-person share pool. */
export interface SharePoolRepository {
  add(input: NewShareItem): { id: string };
  /**
   * The oldest unused, unexpired item for a person that the person may see
   * (an item written from content private to someone else is never offered).
   */
  nextFor(personId: PersonId): ShareItem | undefined;
  /**
   * Up to `limit` unused, unexpired items for a person that the person may
   * see, oldest first. The caller still checks each item against its own
   * audience and joins the item's label.
   */
  pendingFor(personId: PersonId, limit: number): ShareItem[];
  /** Unused, unexpired items of a person (content-free count). */
  countFor(personId: PersonId): number;
  markUsed(id: string): void;
  /** Delete expired items; returns how many. */
  purgeExpired(): number;
}

type Row = {
  id: string;
  person_id: string;
  item: string;
  why: string;
  url: string | null;
  visibility_json: string;
  run_id: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
};

/** Create the SQLite {@link SharePoolRepository}. */
export function createSharePoolRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): SharePoolRepository {
  const toItem = (r: Row): ShareItem => ({
    id: r.id,
    personId: r.person_id,
    item: r.item,
    why: r.why,
    url: r.url,
    visibility: parseJsonColumn(visibilitySchema, r.visibility_json, `share_pool(${r.id})`),
    runId: r.run_id,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    usedAt: r.used_at,
  });
  const live = (personId: PersonId): ShareItem[] =>
    db
      .prepare<[string, string], Row>(
        `SELECT * FROM share_pool WHERE person_id = ? AND used_at IS NULL AND expires_at > ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(personId, deps.clock.now().toISOString())
      .map(toItem)
      .filter((i) => canSee(i.visibility, privateTo(personId)));
  return {
    add(input) {
      const id = deps.ids();
      const now = deps.clock.now();
      db.prepare(
        `INSERT INTO share_pool (id, person_id, item, why, url, visibility_json, run_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.personId,
        input.item,
        input.why,
        input.url ?? null,
        JSON.stringify(input.visibility),
        input.runId ?? null,
        now.toISOString(),
        new Date(now.getTime() + input.days * 86_400_000).toISOString(),
      );
      return { id };
    },
    nextFor(personId) {
      return live(personId)[0];
    },
    pendingFor(personId, limit) {
      return live(personId).slice(0, Math.max(0, limit));
    },
    countFor(personId) {
      return live(personId).length;
    },
    markUsed(id) {
      db.prepare('UPDATE share_pool SET used_at = ? WHERE id = ?').run(
        deps.clock.now().toISOString(),
        id,
      );
    },
    purgeExpired() {
      return db
        .prepare('DELETE FROM share_pool WHERE expires_at <= ?')
        .run(deps.clock.now().toISOString()).changes;
    },
  };
}
