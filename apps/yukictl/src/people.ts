import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { activityLogEntryOf } from '@yuki/activity-log';
import { talkLaneOf } from '@yuki/context';
import { createIdGenerator, type Clock, type Config } from '@yuki/kernel';
import {
  createMemoryRepository,
  createMessageRepository,
  createNaploRepository,
  createPersonDataStore,
  createPersonRepository,
  createTalkAccessRepository,
  createTalkApplicantRepository,
  openDatabase,
} from '@yuki/memory';
import { z } from 'zod';

/** What `people rename|forget --json` did (the web's admin request reads it). */
export const peopleOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('rename'),
    id: z.string(),
    name: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('forget'),
    id: z.string(),
    messages: z.number().int(),
    memories: z.number().int(),
    mindNodes: z.number().int(),
    sessions: z.number().int(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['invalid', 'not_found', 'owner', 'name_mismatch', 'failed']),
    message: z.string(),
  }),
]);
/** What `people rename|forget` did. */
export type PeopleOutcome = z.infer<typeof peopleOutcomeSchema>;

/** Options of {@link peopleCommand}. */
export type PeopleCommandOptions = {
  json?: boolean;
  /** `rename`: the new name. */
  name?: string;
  /** `forget`: their current name, typed again as a confirmation. */
  confirm?: string;
};

/** Dependencies of {@link peopleCommand}. */
export type PeopleCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
  /** Removes a picture file of deleted messages (default: from disk); injectable for tests. */
  removeFile?: (path: string) => void;
};

const USAGE =
  'usage: yukictl people rename <person id> --name <name> [--json] | forget <person id> --confirm <their name> [--json]';

/** A person id as the API names people; never one that reads as an option. */
const PERSON_ID = /^[a-z][a-z0-9_]{0,30}:[A-Za-z0-9_.:-]{1,100}$/;

/**
 * `yukictl people rename | forget`: the owner's corrections to the people she knows. `rename`
 * sets the name she knows a person by. `forget` forgets a person for good, the same way their
 * own deletion on the talk page does: their talk page conversation, the memory entries and mind
 * nodes private to them alone, their talk sessions and their request to talk. Anything shared
 * with others (a channel, a group, the owner) stays. The owner cannot be forgotten, and the
 * person's current name must be typed again. Both write an activity log line (ids and counts
 * only). Runs as yuki, who owns the database.
 */
export function peopleCommand(
  config: Config,
  args: readonly string[],
  opts: PeopleCommandOptions,
  deps: PeopleCommandDeps,
): number {
  const [sub, id] = args;
  const print = (o: PeopleOutcome): number => {
    if (opts.json === true) deps.out(JSON.stringify(o));
    else if (!o.ok) deps.out(o.message);
    else if (o.action === 'rename') deps.out(`${o.id} is now ${o.name}`);
    else
      deps.out(
        `${o.id} forgotten: ${String(o.messages)} messages, ${String(o.memories)} memories, ${String(o.mindNodes)} mind nodes, ${String(o.sessions)} sessions`,
      );
    return o.ok ? 0 : 1;
  };
  if ((sub !== 'rename' && sub !== 'forget') || id === undefined || args.length !== 2) {
    deps.out(USAGE);
    return 2;
  }
  if (!PERSON_ID.test(id)) return print({ ok: false, code: 'invalid', message: 'not a person id' });
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const clock = deps.clock;
    const ids = createIdGenerator({ clock });
    const persons = createPersonRepository(db, { clock });
    const naplo = createNaploRepository(db, { clock });
    const person = persons.get(id);
    if (!person) return print({ ok: false, code: 'not_found', message: `no person ${id}` });

    if (sub === 'rename') {
      if (opts.name === undefined)
        return print({ ok: false, code: 'invalid', message: 'give the new name with --name' });
      const r = persons.rename(id, opts.name);
      if (!r.ok)
        return print({
          ok: false,
          code: r.error.code === 'invalid_name' ? 'invalid' : 'not_found',
          message: r.error.message,
        });
      naplo.append(activityLogEntryOf({ type: 'person_renamed', person: id }, {}));
      return print({ ok: true, action: 'rename', id, name: r.value.displayName });
    }

    // Forgetting: never the owner, and only with their current name typed again.
    if (id === config.owner.person_id)
      return print({ ok: false, code: 'owner', message: 'the owner cannot be forgotten' });
    if (opts.confirm?.trim() !== person.displayName)
      return print({
        ok: false,
        code: 'name_mismatch',
        message: `type their current name (${person.displayName}) with --confirm`,
      });
    const memories = createMemoryRepository(db, { clock, ids });
    const messages = createMessageRepository(db, { clock, ids });
    const erased = createPersonDataStore(db, { memories, messages }).erase(id, talkLaneOf(id));
    const removeFile =
      deps.removeFile ??
      ((path: string) => {
        rmSync(path, { force: true });
      });
    for (const path of erased.files) {
      try {
        removeFile(path);
      } catch {
        // A file left behind holds no more than its message did; the rows are gone.
      }
    }
    const access = createTalkAccessRepository(db, { clock, ids });
    let sessions = 0;
    for (const s of access.sessions())
      if (s.personId === id && s.revokedAt === null && access.revoke(s.id).ok) sessions++;
    createTalkApplicantRepository(db, { clock }).remove(id);
    naplo.append(
      activityLogEntryOf(
        {
          type: 'person_forgotten',
          person: id,
          messages: erased.messages,
          memories: erased.memories,
          nodes: erased.mindNodes,
          sessions,
        },
        {},
      ),
    );
    return print({
      ok: true,
      action: 'forget',
      id,
      messages: erased.messages,
      memories: erased.memories,
      mindNodes: erased.mindNodes,
      sessions,
    });
  } finally {
    db.close();
  }
}
