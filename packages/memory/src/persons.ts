import { z } from 'zod';
import { err, ok, type AppError, type Clock, type PersonId, type Result } from '@yuki/kernel';
import type { Db } from './db.js';
import { parseJsonColumn } from './json.js';

/** Outreach levels of a person. */
export const OUTREACH_LEVELS = ['enabled', 'reduced', 'disabled'] as const;
/** An outreach level. */
export type Outreach = (typeof OUTREACH_LEVELS)[number];

/** Per-person settings. */
export const personSettingsSchema = z.looseObject({
  /**
   * Proactive outreach: `reduced` = at most one self-initiated message per day,
   * `disabled` = nothing self-initiated. Unset = the default of {@link effectiveOutreach}.
   */
  outreach: z.enum(OUTREACH_LEVELS).optional(),
  /** Free-form preferred rhythm, e.g. "evenings". */
  rhythm: z.string().optional(),
  /** Preferred language tag. */
  language: z.string().optional(),
  /** `off`: her presence (game, music, stream) is never read for this person (`!presence off`). */
  presence: z.enum(['on', 'off']).optional(),
});
/** Per-person settings. */
export type PersonSettings = z.infer<typeof personSettingsSchema>;

/**
 * The outreach level in effect: the stored setting, else `enabled` for the
 * owner and `disabled` for everyone else (see DECISIONS.md).
 */
export function effectiveOutreach(
  settings: PersonSettings | undefined,
  personId: PersonId,
  ownerId: PersonId,
): Outreach {
  return settings?.outreach ?? (personId === ownerId ? 'enabled' : 'disabled');
}

/** A person known to Yuki, possibly reachable on several platforms. */
export type PersonRecord = {
  id: PersonId;
  displayName: string;
  createdAt: string;
  settings: PersonSettings;
  platformIds: string[];
};

/** Why a person operation failed. */
export type PersonError = AppError<'person_not_found' | 'platform_id_taken'>;

/** Persons and their platform ids. */
export interface PersonRepository {
  /**
   * Resolve a platform id to its person, creating the person (with the
   * platform id as canonical id) when it is new.
   */
  ensure(platformId: string, displayName: string): PersonRecord;
  /** The person a platform id belongs to. */
  resolve(platformId: string): PersonId | undefined;
  /** Attach another platform id to an existing person. */
  link(platformId: string, personId: PersonId): Result<void, PersonError>;
  /** Read a person by canonical id. */
  get(personId: PersonId): PersonRecord | undefined;
  /** All persons. */
  list(): PersonRecord[];
  /**
   * The name she knows a person by, set by the owner (1 to 100 characters after trimming;
   * line breaks become spaces).
   */
  rename(
    personId: PersonId,
    displayName: string,
  ): Result<PersonRecord, PersonError | AppError<'invalid_name'>>;
  /** Merge a settings patch. */
  updateSettings(
    personId: PersonId,
    patch: Partial<PersonSettings>,
  ): Result<PersonSettings, PersonError>;
}

type Row = { id: string; display_name: string; created_at: string; settings_json: string };

/** Create the SQLite {@link PersonRepository}. */
export function createPersonRepository(db: Db, deps: { clock: Clock }): PersonRepository {
  const selectPerson = db.prepare<[string], Row>('SELECT * FROM persons WHERE id = ?');
  const selectIds = db.prepare<[string], { platform_id: string }>(
    'SELECT platform_id FROM person_ids WHERE person_id = ? ORDER BY platform_id',
  );
  const resolveStmt = db.prepare<[string], { person_id: string }>(
    'SELECT person_id FROM person_ids WHERE platform_id = ?',
  );
  const insertPerson = db.prepare(
    'INSERT INTO persons (id, display_name, created_at, settings_json) VALUES (?, ?, ?, ?)',
  );
  const insertId = db.prepare('INSERT INTO person_ids (platform_id, person_id) VALUES (?, ?)');

  const toRecord = (row: Row): PersonRecord => ({
    id: row.id,
    displayName: row.display_name,
    createdAt: row.created_at,
    settings: parseJsonColumn(
      personSettingsSchema,
      row.settings_json,
      `persons.settings_json(${row.id})`,
    ),
    platformIds: selectIds.all(row.id).map((r) => r.platform_id),
  });

  const get = (personId: PersonId): PersonRecord | undefined => {
    const row = selectPerson.get(personId);
    return row ? toRecord(row) : undefined;
  };

  const ensure = db.transaction((platformId: string, displayName: string): PersonRecord => {
    const existing = resolveStmt.get(platformId);
    if (existing) {
      const p = get(existing.person_id);
      if (p) return p;
    }
    insertPerson.run(platformId, displayName, deps.clock.now().toISOString(), '{}');
    insertId.run(platformId, platformId);
    const created = get(platformId);
    if (!created) throw new Error('person insert failed');
    return created;
  });

  return {
    ensure: (platformId, displayName) => ensure(platformId, displayName),
    resolve: (platformId) => resolveStmt.get(platformId)?.person_id,
    link(platformId, personId) {
      if (!selectPerson.get(personId)) {
        return err({ code: 'person_not_found', message: `unknown person ${personId}` });
      }
      const current = resolveStmt.get(platformId);
      if (current) {
        if (current.person_id === personId) return ok();
        return err({
          code: 'platform_id_taken',
          message: `${platformId} already belongs to ${current.person_id}`,
        });
      }
      insertId.run(platformId, personId);
      return ok();
    },
    get,
    list: () => db.prepare<[], Row>('SELECT * FROM persons ORDER BY id').all().map(toRecord),
    rename(personId, displayName) {
      const name = displayName.replace(/\s+/g, ' ').trim();
      if (name.length === 0 || name.length > 100)
        return err({ code: 'invalid_name', message: 'a name is 1 to 100 characters' });
      if (!selectPerson.get(personId))
        return err({ code: 'person_not_found', message: `unknown person ${personId}` });
      db.prepare('UPDATE persons SET display_name = ? WHERE id = ?').run(name, personId);
      const after = get(personId);
      return after ? ok(after) : err({ code: 'person_not_found', message: personId });
    },
    updateSettings(personId, patch) {
      const p = get(personId);
      if (!p) return err({ code: 'person_not_found', message: `unknown person ${personId}` });
      const next = personSettingsSchema.parse({ ...p.settings, ...patch });
      db.prepare('UPDATE persons SET settings_json = ? WHERE id = ?').run(
        JSON.stringify(next),
        personId,
      );
      return ok(next);
    },
  };
}
