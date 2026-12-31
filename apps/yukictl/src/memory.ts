import { join } from 'node:path';
import { activityLogEntryOf } from '@yuki/activity-log';
import { createIdGenerator, formatHhMm, localDayKey, type Clock, type Config } from '@yuki/kernel';
import {
  MEMORY_KINDS,
  createMemoryRepository,
  createNaploRepository,
  createTaint,
  openDatabase,
} from '@yuki/memory';
import {
  labelOf,
  queryMemories,
  readMemoryDetail,
  resolvePersons,
  type MemoryItem,
} from '@yuki/observability';
import { z } from 'zod';

/** Dependencies of the memory commands. */
export type MemoryCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** What `memory revert` did, as `--json` prints it (the web's admin request reads it). */
export const memoryOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    id: z.string(),
    rev: z.number().int(),
    revisions: z.number().int(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_memory', 'unknown_revision', 'failed']),
    message: z.string(),
    /** The memory store's own error code when it refused the revert. */
    cause: z.string().optional(),
  }),
]);
/** What `memory revert` did. */
export type MemoryOutcome = z.infer<typeof memoryOutcomeSchema>;

/** What `memory forget --json` did (the web's admin request reads it). */
export const memoryForgetOutcomeSchema = z.union([
  z.strictObject({ ok: z.literal(true), id: z.string(), nodes: z.number().int() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_memory', 'failed']),
    message: z.string(),
  }),
]);
/** What `memory forget` did. */
export type MemoryForgetOutcome = z.infer<typeof memoryForgetOutcomeSchema>;

const USAGE =
  'usage: yukictl memory search <text> [--kind <kind>] [--person <id|name>] [--json] | show <id> [--json] | revert <id> <rev> [--json] | forget <id> [--json]';
const SEARCH_LIMIT = 50;
const kindSchema = z.enum(MEMORY_KINDS);

/**
 * `yukictl memory search | show | revert`: the owner's view of every memory
 * (all compartments, with their labels). `revert` restores one revision's
 * content, title and status through the memory store, so the revert itself is
 * a new revision, and writes an activity log line (ids only). `forget` forgets
 * one entry for good the way her forget tool does (its text and revisions are
 * overwritten, the mind node mirroring it and its vectors go). Runs as yuki,
 * who owns the database.
 */
export function memoryCommand(
  config: Config,
  args: readonly string[],
  opts: { json: boolean; kind?: string; person?: string },
  deps: MemoryCommandDeps,
): number {
  const [sub, a, b] = args;
  if (
    (sub !== 'search' && sub !== 'show' && sub !== 'revert' && sub !== 'forget') ||
    a === undefined ||
    (sub === 'revert' && b === undefined)
  ) {
    deps.out(USAGE);
    return 2;
  }
  const kind = opts.kind !== undefined ? kindSchema.safeParse(opts.kind) : undefined;
  if (kind && !kind.success) {
    deps.out(`unknown memory kind ${String(opts.kind)}: one of ${MEMORY_KINDS.join(', ')}`);
    return 2;
  }
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const tz = config.timezone;
    const when = (iso: string): string =>
      `${localDayKey(new Date(iso), tz)} ${formatHhMm(new Date(iso), tz)}`;
    const label = (m: Pick<MemoryItem, 'visibility'>): string =>
      m.visibility.kind === 'public' ? 'public' : `private[${m.visibility.audience.join(',')}]`;

    if (sub === 'search') {
      const items = queryMemories(
        db,
        {
          q: a,
          ...(kind?.success === true ? { kind: kind.data } : {}),
          ...(opts.person !== undefined ? { persons: resolvePersons(db, opts.person) } : {}),
        },
        0,
        SEARCH_LIMIT,
      );
      if (opts.json) {
        deps.out(JSON.stringify({ items }));
        return 0;
      }
      if (items.length === 0) deps.out('No memories match.');
      for (const m of items)
        deps.out(
          `${m.id}  ${when(m.updatedAt)}  ${m.kind}  ${m.status}  ${label(m)}${m.personName !== null ? `  ${m.personName}` : ''}  revs ${String(m.revisions)}\n    ${m.title !== null ? `${m.title}: ` : ''}${m.content.replace(/\s+/g, ' ').slice(0, 200)}`,
        );
      return 0;
    }

    if (sub === 'show') {
      const d = readMemoryDetail(db, a);
      if (!d) {
        deps.out(`no memory ${a}`);
        return 1;
      }
      if (opts.json) {
        deps.out(JSON.stringify(d));
        return 0;
      }
      const m = d.memory;
      deps.out(
        `${m.id}  ${m.kind}${m.section !== null ? `/${m.section}` : ''}  ${m.status}  ${label(m)}${m.personName !== null ? `  ${m.personName}` : ''}`,
      );
      deps.out(`created ${when(m.createdAt)} · updated ${when(m.updatedAt)}`);
      if (m.title !== null) deps.out(`title: ${m.title}`);
      deps.out(m.content);
      if (d.revisions.length === 0) deps.out('\nNo earlier revisions.');
      for (const r of d.revisions)
        deps.out(
          `\nrev ${String(r.rev)}  ${when(r.ts)}  ${r.status}  ${label(r)}${r.changedByRunId !== null ? `  run ${r.changedByRunId}` : ''}${r.reason !== null ? `  (${r.reason})` : ''}\n    ${r.title !== null ? `${r.title}: ` : ''}${r.content.replace(/\s+/g, ' ').slice(0, 300)}`,
        );
      return 0;
    }

    if (sub === 'forget') {
      const done = (o: MemoryForgetOutcome): number => {
        deps.out(
          opts.json ? JSON.stringify(o) : o.ok ? `Memory ${o.id} forgotten for good.` : o.message,
        );
        return o.ok ? 0 : 1;
      };
      const row = db
        .prepare<[string], { kind: string }>(
          "SELECT kind FROM memories WHERE id = ? AND status != 'deleted'",
        )
        .get(a);
      if (!row)
        return done({
          ok: false,
          code: 'unknown_memory',
          message: `no memory ${a}: see yukictl memory search`,
        });
      const memories = createMemoryRepository(db, {
        clock: deps.clock,
        ids: createIdGenerator({ clock: deps.clock }),
      });
      // As her forget tool: the mind node mirroring the entry first (it purges the entry with
      // its derived thoughts), then the entry itself if no node mirrored it.
      const nodes = db
        .prepare<[string], { id: string }>('SELECT id FROM mind_nodes WHERE legacy_ref = ?')
        .all(`memories:${a}`)
        .map((n) => n.id);
      const mind = memories.purgeMind(nodes);
      const purged = [...mind.memories.map((m) => m.id), ...memories.purge([a])];
      if (!purged.includes(a))
        return done({ ok: false, code: 'failed', message: `memory ${a} was not forgotten` });
      db.prepare('DELETE FROM embeddings WHERE memory_id = ?').run(a);
      createNaploRepository(db, { clock: deps.clock }).append(
        activityLogEntryOf(
          { type: 'forgotten', requester: 'owner', ids: [a], kinds: [row.kind], count: 1 },
          {},
        ),
      );
      return done({ ok: true, id: a, nodes: mind.nodes.length });
    }

    const print = (o: MemoryOutcome): number => {
      if (opts.json) deps.out(JSON.stringify(o));
      else
        deps.out(
          o.ok
            ? `Memory ${o.id} reverted to rev ${String(o.rev)} (now ${String(o.revisions)} revisions).`
            : `${o.message}${o.cause !== undefined ? ` (${o.cause})` : ''}`,
        );
      return o.ok ? 0 : 1;
    };
    const rev = Number(b);
    if (!Number.isInteger(rev) || rev < 1)
      return print({ ok: false, code: 'unknown_revision', message: `no revision ${String(b)}` });
    const row = db
      .prepare<[string], { visibility_json: string }>(
        "SELECT visibility_json FROM memories WHERE id = ? AND status != 'deleted'",
      )
      .get(a);
    if (!row)
      return print({
        ok: false,
        code: 'unknown_memory',
        message: `no memory ${a}: see yukictl memory search`,
      });
    // The owner reverts in the entry's own compartment: its current label is both the
    // audience and the taint, so the result is never looser than it is now.
    const current = labelOf(row.visibility_json);
    const ids = createIdGenerator({ clock: deps.clock });
    const memories = createMemoryRepository(db, { clock: deps.clock, ids });
    const r = memories.revert(a, rev, current, createTaint(current), {
      reason: `reverted to rev ${String(rev)} by the owner`,
    });
    if (!r.ok) {
      if (r.error.code === 'revision_not_found')
        return print({ ok: false, code: 'unknown_revision', message: r.error.message });
      if (r.error.code === 'memory_not_found')
        return print({ ok: false, code: 'unknown_memory', message: r.error.message });
      return print({
        ok: false,
        code: 'failed',
        message: r.error.message.slice(0, 300),
        cause: r.error.code,
      });
    }
    createNaploRepository(db, { clock: deps.clock }).append(
      activityLogEntryOf({ type: 'memory_reverted', memory: a, rev }, {}),
    );
    return print({
      ok: true,
      id: a,
      rev,
      revisions: readMemoryDetail(db, a)?.revisions.length ?? 0,
    });
  } finally {
    db.close();
  }
}
