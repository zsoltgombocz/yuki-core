import { join } from 'node:path';
import { createIdGenerator, type Clock, type Config } from '@yuki/kernel';
import {
  PUBLIC,
  createMindRepository,
  createTaint,
  createProductionRepository,
  openDatabase,
  type Production,
  type ProductionState,
} from '@yuki/memory';
import { z } from 'zod';

/** Dependencies of {@link productionsCommand}. */
export type ProductionsCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** The owner's decision: start an accepted idea, or review a script (or a failed production). */
export type ReviewDecision = 'start' | 'approve' | 'changes' | 'reject';

/** What `productions review … --json` did (the web's admin request reads it). */
export const reviewOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    id: z.string(),
    decision: z.enum(['start', 'approve', 'changes', 'reject', 'new']),
    state: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_production', 'bad_state', 'note_required', 'failed']),
    message: z.string(),
  }),
]);
/** What `productions review` did. */
export type ReviewOutcome = z.infer<typeof reviewOutcomeSchema>;

/** Longest owner note kept with a change request. */
export const REVIEW_NOTE_MAX = 2000;

/**
 * A production on a topic of the owner's own: a public project node (origin
 * owner) holds it, and research starts at once.
 */
export function newProduction(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  title: string,
  note: string,
): ReviewOutcome {
  const t = title.trim().slice(0, 120);
  const n = note.trim().slice(0, 600);
  if (t === '' || n === '')
    return {
      ok: false,
      code: 'note_required',
      message: 'give a title and say what it should be about',
    };
  const ids = createIdGenerator({ clock });
  const mind = createMindRepository(db, { clock, ids });
  const node = mind.createNode(
    {
      type: 'project',
      title: t,
      body: n,
      status: 'active',
      score: 0.5,
      data: { goal: n, notes: [] },
      origin: 'owner',
      timeline: `the owner asked for a video: ${t}`,
    },
    createTaint(PUBLIC),
  );
  if (!node.ok) return { ok: false, code: 'failed', message: node.error.message.slice(0, 300) };
  const repo = createProductionRepository(db, { clock, ids });
  const p = repo.create({
    projectId: node.value.id,
    title: t,
    pitch: n,
    origin: { node: node.value.id, owner: true },
    reason: 'the owner asked for this video',
  });
  if (!p.ok) return { ok: false, code: 'failed', message: p.error.message.slice(0, 300) };
  const r = repo.move(p.value.id, 'researching', {
    actor: 'owner',
    reason: 'the owner started it',
  });
  return r.ok
    ? { ok: true, id: p.value.id, decision: 'new', state: r.value.state }
    : { ok: false, code: 'failed', message: r.error.message.slice(0, 300) };
}

/**
 * The owner moves a production:
 * - start an accepted idea (or a deferred one): research begins; nothing is
 *   researched for a video before the owner starts it;
 * - approve a script in `script_review`: that revision is frozen and the
 *   production waits for video production;
 * - ask for changes (a note is required) on a script, a video or a failed
 *   production: she revises it (a failed one without any script researches again);
 * - reject: it ends.
 */
export function reviewProduction(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  id: string,
  decision: ReviewDecision,
  note: string | undefined,
): ReviewOutcome {
  const repo = createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const p = repo.get(id);
  if (!p) return { ok: false, code: 'unknown_production', message: `no production ${id}` };
  const text = note?.trim().slice(0, REVIEW_NOTE_MAX) ?? '';
  let to: ProductionState;
  let patch: Parameters<typeof repo.move>[3] = {};
  if (decision === 'start') {
    if (p.state !== 'idea_accepted' && p.state !== 'deferred')
      return {
        ok: false,
        code: 'bad_state',
        message: `production ${id} is ${p.state}: only an accepted idea can be started`,
      };
    to = 'researching';
    if (text !== '') patch = { note: text };
  } else if (decision === 'approve') {
    if (p.state !== 'script_review')
      return {
        ok: false,
        code: 'bad_state',
        message: `production ${id} is ${p.state}: only a script in review can be approved`,
      };
    to = 'producing';
    patch = { approvedRevision: p.revision };
  } else if (decision === 'changes') {
    if (text === '') return { ok: false, code: 'note_required', message: 'say what should change' };
    if (p.state !== 'script_review' && p.state !== 'video_review' && p.state !== 'failed')
      return {
        ok: false,
        code: 'bad_state',
        message: `production ${id} is ${p.state}: nothing to change yet`,
      };
    to = p.state === 'failed' && p.revision === 0 ? 'researching' : 'revising';
    patch = { note: text, selfRevisions: 0, failure: null };
  } else {
    if (p.state === 'rejected' || p.state === 'published' || p.state === 'approved')
      return { ok: false, code: 'bad_state', message: `production ${id} is ${p.state}` };
    to = 'rejected';
  }
  const r = repo.move(
    id,
    to,
    {
      actor: 'owner',
      expect: p.state,
      reason:
        decision === 'start'
          ? `the owner started it${text !== '' ? `: ${text}` : ''}`
          : decision === 'approve'
            ? `the owner approved revision ${String(p.revision)}`
            : decision === 'changes'
              ? `the owner asked for changes: ${text}`
              : `the owner rejected it${text !== '' ? `: ${text}` : ''}`,
    },
    patch,
  );
  return r.ok
    ? { ok: true, id, decision, state: r.value.state }
    : { ok: false, code: 'failed', message: r.error.message.slice(0, 300) };
}

const line = (p: Production): string =>
  `${p.id}  ${p.state.padEnd(13)} rev ${String(p.revision)}  ${p.format ?? '-'}  ${p.title}`;

/** `yukictl productions [list] | show <id> | start <id> | new "<title>" --note … | review <id> approve|changes|reject [--note …]`. */
export function productionsCommand(
  config: Config,
  sub: string | undefined,
  args: { id?: string; decision?: string; note?: string; json: boolean },
  deps: ProductionsCommandDeps,
): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const repo = createProductionRepository(db, {
      clock: deps.clock,
      ids: createIdGenerator({ clock: deps.clock }),
    });
    if (sub === undefined || sub === 'list') {
      const all = repo.list({ limit: 100 });
      if (args.json) deps.out(JSON.stringify(all));
      else if (all.length === 0) deps.out('no productions yet');
      else for (const p of all) deps.out(line(p));
      return 0;
    }
    if (sub === 'show' && args.id !== undefined) {
      const p = repo.get(args.id);
      if (!p) {
        deps.out(`no production ${args.id}`);
        return 1;
      }
      const revisions = repo.revisions(p.id);
      const events = repo.events(p.id);
      if (args.json) {
        deps.out(JSON.stringify({ production: p, revisions, events, costUsd: repo.costUsd(p.id) }));
        return 0;
      }
      deps.out(line(p));
      deps.out(`  idea: ${p.pitch}`);
      if (p.note) deps.out(`  your note: ${p.note}`);
      if (p.failure) deps.out(`  failed: ${p.failure}`);
      deps.out(`  spent: $${repo.costUsd(p.id).toFixed(4)}`);
      const last = revisions.at(-1);
      if (last) {
        deps.out(`  revision ${String(last.revision)}: ${last.package.workingTitle}`);
        const verdicts = new Map((last.check?.lines ?? []).map((c) => [c.line, c.verdict]));
        last.package.lines.forEach((l, i) => {
          deps.out(
            `    ${String(i).padStart(2)} [${l.mark}${verdicts.has(i) ? ` ${verdicts.get(i) ?? ''}` : ''}] ${l.text}${l.sources.length > 0 ? ` (${l.sources.join(', ')})` : ''}`,
          );
        });
        for (const s of last.package.sources) deps.out(`    ${s.id} ${s.title} <${s.url}>`);
        if (last.filter && !last.filter.ok)
          deps.out(
            `  filters: ${last.filter.hits.map((h) => `${h.layer} ${h.category}`).join(', ')}`,
          );
      }
      for (const e of events)
        deps.out(
          `  ${e.ts.slice(0, 16)} ${e.actor} ${e.from ?? '-'} → ${e.to}${e.reason ? `: ${e.reason}` : ''}`,
        );
      return 0;
    }
    if (sub === 'new' && args.id !== undefined) {
      // `productions new "<title>" --note "<what it should be about>"`
      const o = newProduction(db, deps.clock, args.id, args.note ?? '');
      deps.out(args.json ? JSON.stringify(o) : o.ok ? `${o.id}: ${o.state}` : o.message);
      return o.ok ? 0 : 1;
    }
    if (sub === 'start' && args.id !== undefined) {
      const o = reviewProduction(db, deps.clock, args.id, 'start', args.note);
      deps.out(
        args.json ? JSON.stringify(o) : o.ok ? `${o.id}: ${o.state}` : `${args.id}: ${o.message}`,
      );
      return o.ok ? 0 : 1;
    }
    if (sub === 'review' && args.id !== undefined) {
      const d = args.decision;
      if (d !== 'approve' && d !== 'changes' && d !== 'reject') {
        deps.out('usage: yukictl productions review <id> approve|changes|reject [--note <text>]');
        return 2;
      }
      const o = reviewProduction(db, deps.clock, args.id, d, args.note);
      deps.out(
        args.json ? JSON.stringify(o) : o.ok ? `${o.id}: ${o.state}` : `${args.id}: ${o.message}`,
      );
      return o.ok ? 0 : 1;
    }
    deps.out(
      'usage: yukictl productions [list] | show <id> | start <id> [--note <text>] | new "<title>" --note "<what it is about>" | review <id> approve|changes|reject [--note <text>] [--json]',
    );
    return 2;
  } finally {
    db.close();
  }
}
