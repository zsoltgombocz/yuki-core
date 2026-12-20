import { join } from 'node:path';
import { activityLogEntryOf } from '@yuki/activity-log';
import { createIdGenerator, formatHhMm, localDayKey, type Clock, type Config } from '@yuki/kernel';
import {
  PUBLIC,
  createJobRepository,
  createMemoryRepository,
  createNaploRepository,
  createPersonRepository,
  createPromiseStateRepository,
  createTaint,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { HEARTBEAT_JOB, heartbeatBalance, heartbeatLog, listOpenPromises } from '@yuki/slowloop';
import { z } from 'zod';

/** Dependencies of the promise commands. */
export type PromiseCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** What `promise done` / `promise drop` did, as `--json` prints it (the web's admin request reads it). */
export const promiseOutcomeSchema = z.union([
  z.strictObject({ ok: z.literal(true), action: z.enum(['done', 'drop']), id: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_promise', 'failed']),
    message: z.string(),
  }),
]);
/** What `promise done` / `promise drop` did. */
export type PromiseOutcome = z.infer<typeof promiseOutcomeSchema>;

/**
 * `yukictl promise list | done <id> | drop <id>`: the owner's view of the open
 * promises. `done` closes one as kept, `drop` archives it as no longer wanted
 * (memory status `archived`, so it is kept, not deleted); both write an
 * activity log line. Runs as yuki, who owns the database.
 */
export function promiseCommand(
  config: Config,
  sub: string | undefined,
  id: string | undefined,
  opts: { json: boolean },
  deps: PromiseCommandDeps,
): number {
  if (sub !== 'list' && sub !== 'done' && sub !== 'drop') {
    deps.out('usage: yukictl promise list | done <id> | drop <id> [--json]');
    return 2;
  }
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const ids = createIdGenerator({ clock: deps.clock });
    const memories = createMemoryRepository(db, { clock: deps.clock, ids });
    const persons = createPersonRepository(db, { clock: deps.clock });
    const states = createPromiseStateRepository(db, { clock: deps.clock });
    const list = listOpenPromises(
      { memories, persons, states },
      deps.clock.nowMs(),
      config.slowloop.promises.stale_days,
    );
    if (sub === 'list') {
      if (opts.json) {
        deps.out(JSON.stringify({ items: list }));
        return 0;
      }
      if (list.length === 0) deps.out('No open promises.');
      const tz = config.timezone;
      const when = (iso: string): string =>
        `${localDayKey(new Date(iso), tz)} ${formatHhMm(new Date(iso), tz)}`;
      for (const p of list) {
        const flags = [
          ...(p.status === 'waiting_on_other' ? ['waiting on someone'] : []),
          ...(p.dueAt !== null ? [`due ${when(p.dueAt)}`] : []),
          ...(p.stale ? ['stale'] : []),
        ];
        deps.out(
          `${p.id}  ${when(p.createdAt)}  ${p.person?.name ?? '(nobody in particular)'}${flags.length > 0 ? `  [${flags.join(', ')}]` : ''}\n    ${p.content}`,
        );
      }
      return 0;
    }
    const print = (o: PromiseOutcome): number => {
      if (opts.json) deps.out(JSON.stringify(o));
      else
        deps.out(
          o.ok ? `Promise ${o.id} ${o.action === 'done' ? 'closed' : 'dropped'}.` : o.message,
        );
      return o.ok ? 0 : 1;
    };
    const target = list.find((p) => p.id === id);
    if (id === undefined || !target)
      return print({
        ok: false,
        code: 'unknown_promise',
        message: `no open promise ${id ?? '(none given)'}: see yukictl promise list`,
      });
    const audience = target.person ? privateTo(target.person.id) : PUBLIC;
    const memory = memories.get(target.id, audience);
    if (!memory) return print({ ok: false, code: 'unknown_promise', message: 'promise not found' });
    const r = memories.update(
      target.id,
      { status: sub === 'done' ? 'done' : 'archived' },
      audience,
      createTaint(memory.visibility),
      { reason: sub === 'done' ? 'closed by the owner' : 'dropped by the owner' },
    );
    if (!r.ok) return print({ ok: false, code: 'failed', message: r.error.message });
    createNaploRepository(db, { clock: deps.clock }).append(
      activityLogEntryOf({ type: 'promise_closed', action: sub, promise: target.id }, {}),
    );
    return print({ ok: true, action: sub, id: target.id });
  } finally {
    db.close();
  }
}

/**
 * `yukictl heartbeats [--json]`: the last 24 hours of heartbeats by kind and
 * the kind that dominates them, if any (the doctor's balance warning reads it).
 */
export function heartbeatsCommand(
  config: Config,
  opts: { json: boolean },
  deps: PromiseCommandDeps,
): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const jobs = createJobRepository(db, { clock: deps.clock });
    const balance = heartbeatBalance(
      heartbeatLog(jobs.get(HEARTBEAT_JOB)?.state),
      deps.clock.nowMs(),
      config.slowloop.heartbeat.imbalance_warn_share,
    );
    if (opts.json) deps.out(JSON.stringify(balance));
    else {
      const c = balance.counts;
      deps.out(
        `last 24 h: ${String(balance.total)} heartbeats: promise ${String(c.promise)}, roam ${String(c.roam)}, inner ${String(c.inner)}, rest ${String(c.rest)}`,
      );
      if (balance.dominant)
        deps.out(
          `${balance.dominant.kind} took ${String(balance.dominant.percent)}% of them: see yukictl promise list`,
        );
    }
    return 0;
  } finally {
    db.close();
  }
}
