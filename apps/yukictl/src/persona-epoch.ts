import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { activityLogEntryOf } from '@yuki/activity-log';
import type { Clock, Config } from '@yuki/kernel';
import { createIdGenerator } from '@yuki/kernel';
import {
  createNaploRepository,
  createPersonaEpochRepository,
  createSessionRepository,
  openDatabase,
  type EpochCounts,
  type PersonaEpoch,
} from '@yuki/memory';
import { loadPersona } from '@yuki/persona';
import { z } from 'zod';

/** Dependencies of the persona epoch commands. */
export type PersonaEpochDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** Ask the owner; false when there is no terminal to ask on. */
  confirm: (question: string) => Promise<boolean>;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** {@link EpochOutcome} as JSON, for the admin processor that reads it back. */
export const epochOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.enum(['new', 'revert']),
    epoch: z.strictObject({ id: z.string(), startedAt: z.string(), name: z.string() }),
    counts: z.strictObject({
      memories: z.number().int(),
      shares: z.number().int(),
      notes: z.number().int(),
    }),
    kept: z.array(z.string()).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['no_epoch', 'other_epoch', 'not_confirmed', 'persona']),
    message: z.string(),
  }),
]);

/** What `new-epoch` or `revert-epoch` did, as `--json` prints it (the web's admin request reads it). */
export type EpochOutcome = z.infer<typeof epochOutcomeSchema>;

const NOTES = 'notes';

/** Every file below `dir`, relative to it. */
function filesBelow(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** Remove the empty directories below and including `dir`. */
function pruneEmpty(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) pruneEmpty(p);
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

const stamp = (iso: string): string => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * `yukictl persona new-epoch | epochs | revert-epoch`: a clean start for a new
 * persona, and its undo. Starting an epoch archives (never deletes) the old
 * persona's own memories (what she learned about herself, journal, lessons,
 * notes, lore, day log, her own curiosities) and unused share pool items, moves
 * her notes folder to `archive/persona-epochs/<time>/notes` in the workspace,
 * and closes the open conversation sessions. Person facts, threads, promises
 * and the shared history stay; from then on the context shows the old
 * persona's messages only as summaries. One activity log line records it.
 * Runs as the `yuki` user on the server (the wrapper switches).
 */
export async function personaEpochCommand(
  config: Config,
  sub: 'new-epoch' | 'epochs' | 'revert-epoch',
  opts: {
    yes: boolean;
    json: boolean;
    /** revert-epoch: only when this epoch is the active one (the web names the one it showed). */
    epochId?: string;
  },
  deps: PersonaEpochDeps,
): Promise<number> {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const ids = createIdGenerator({ clock: deps.clock });
    const epochs = createPersonaEpochRepository(db, { clock: deps.clock, ids });
    const log = createNaploRepository(db, { clock: deps.clock });
    const workspace = config.paths.workspace_dir;
    const report = (o: EpochOutcome): number => {
      if (opts.json) deps.out(JSON.stringify(o));
      else if (!o.ok) deps.out(o.message);
      return o.ok ? 0 : o.code === 'not_confirmed' ? 1 : 2;
    };

    if (sub === 'epochs') {
      const all = epochs.list();
      if (opts.json) deps.out(JSON.stringify(all));
      else if (all.length === 0) deps.out('no persona epochs');
      for (const e of opts.json ? [] : all)
        deps.out(
          `${e.id}  ${e.startedAt}  ${e.name}${e.revertedAt !== null ? `  (reverted ${e.revertedAt})` : e.id === epochs.active()?.id ? '  (active)' : ''}`,
        );
      return 0;
    }

    if (sub === 'new-epoch') {
      const persona = loadPersona(config.paths.persona_dir);
      if (!persona.ok)
        return report({ ok: false, code: 'persona', message: persona.error.message });
      const name = persona.value.name;
      if (
        !opts.yes &&
        !(await deps.confirm(
          `Start a new persona epoch for ${name}? The old persona's own memories and notes are archived (not deleted); revert with "yukictl persona revert-epoch".`,
        ))
      )
        return report({ ok: false, code: 'not_confirmed', message: 'Nothing changed.' });

      const now = deps.clock.now().toISOString();
      const notesDir = join(workspace, NOTES);
      const notes = filesBelow(notesDir);
      let notesArchive: string | null = null;
      if (notes.length > 0) {
        notesArchive = join('archive', 'persona-epochs', stamp(now), NOTES);
        mkdirSync(dirname(join(workspace, notesArchive)), { recursive: true });
        renameSync(notesDir, join(workspace, notesArchive));
        mkdirSync(notesDir, { recursive: true });
      }
      let started: { epoch: PersonaEpoch; counts: EpochCounts };
      try {
        started = epochs.start({ name, notesArchive });
      } catch (e) {
        // Put the notes back: the database is unchanged.
        if (notesArchive !== null) {
          rmdirSync(notesDir);
          renameSync(join(workspace, notesArchive), notesDir);
        }
        throw e;
      }
      const sessions = createSessionRepository(db, {
        clock: deps.clock,
        ids,
        timezone: config.timezone,
      });
      // A fresh session per lane: the history layer starts with the new persona.
      for (const s of sessions.listOpen()) sessions.close(s.id);
      const counts = { ...started.counts, notes: notes.length };
      log.append(
        activityLogEntryOf(
          {
            type: 'persona_epoch',
            action: 'new',
            epoch: started.epoch.id,
            archived: counts.memories,
            shares: counts.shares,
            notes: counts.notes,
          },
          {},
        ),
      );
      if (!opts.json)
        deps.out(
          `Persona epoch ${started.epoch.id} started for ${name}: ${String(counts.memories)} memories and ${String(counts.shares)} share pool items archived, ${String(counts.notes)} notes moved to ${notesArchive ?? '(no notes)'}.`,
        );
      return report({
        ok: true,
        action: 'new',
        epoch: { id: started.epoch.id, startedAt: started.epoch.startedAt, name },
        counts,
      });
    }

    // revert-epoch
    const active = epochs.active();
    if (!active)
      return report({ ok: false, code: 'no_epoch', message: 'No active persona epoch to revert.' });
    if (opts.epochId !== undefined && opts.epochId !== active.id)
      return report({
        ok: false,
        code: 'other_epoch',
        message: `The active epoch is ${active.id}, not ${opts.epochId}: nothing changed.`,
      });
    if (
      !opts.yes &&
      !(await deps.confirm(
        `Revert persona epoch ${active.id} (${active.name}, ${active.startedAt})? Its archived memories and notes come back.`,
      ))
    )
      return report({ ok: false, code: 'not_confirmed', message: 'Nothing changed.' });
    const counts = epochs.revert(active.id) ?? { memories: 0, shares: 0 };
    let restored = 0;
    const kept: string[] = [];
    if (active.notesArchive !== null) {
      const from = join(workspace, active.notesArchive);
      const notesDir = join(workspace, NOTES);
      for (const f of filesBelow(from)) {
        const target = join(notesDir, f);
        if (existsSync(target)) {
          kept.push(join(active.notesArchive, f));
          continue;
        }
        mkdirSync(dirname(target), { recursive: true });
        renameSync(join(from, f), target);
        restored++;
      }
      pruneEmpty(from);
    }
    log.append(
      activityLogEntryOf(
        {
          type: 'persona_epoch',
          action: 'revert',
          epoch: active.id,
          archived: counts.memories,
          shares: counts.shares,
          notes: restored,
        },
        {},
      ),
    );
    if (!opts.json) {
      deps.out(
        `Persona epoch ${active.id} reverted: ${String(counts.memories)} memories, ${String(counts.shares)} share pool items and ${String(restored)} notes restored.`,
      );
      for (const k of kept)
        deps.out(`  kept in the archive (a note with that path exists now): ${k}`);
    }
    return report({
      ok: true,
      action: 'revert',
      epoch: { id: active.id, startedAt: active.startedAt, name: active.name },
      counts: { ...counts, notes: restored },
      ...(kept.length > 0 ? { kept } : {}),
    });
  } finally {
    db.close();
  }
}
