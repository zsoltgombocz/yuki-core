import { z } from 'zod';

/**
 * The owner's timed say over her own initiative, and answers given outside the
 * running daemon, kept in the `jobs` table: `yukictl mind apply` (run by the admin
 * processor) writes them, the daemon reads them at its next decision and once a
 * minute. Replies to people are never affected.
 */

/** The jobs-table key of the initiative state (paused / quiet, each with an end). */
export const INITIATIVE_JOB = 'initiative_mode';
/** The jobs-table key of answers given from the admin (the daemon follows them up). */
export const MIND_INBOX_JOB = 'mind_admin_inbox';
/** The daemon's cursor into {@link MIND_INBOX_JOB}. */
export const MIND_INBOX_CURSOR_JOB = 'mind_admin_inbox_cursor';

/** The part of the jobs repository these helpers use. */
export type JobStateStore = {
  get(name: string): { state: unknown } | undefined;
  saveState(name: string, state: unknown): void;
};

const spanSchema = z.object({ until: z.number().nullable() }).nullable();
const initiativeSchema = z.object({
  paused: spanSchema.default(null),
  quiet: spanSchema.default(null),
});

/** Her initiative as the owner set it, now. */
export type InitiativeNow = {
  /** Her own initiative (the loop's steps) waits; replies still go. */
  paused: boolean;
  /** She asks for no message of her own (requests are not even made). */
  quiet: boolean;
  /** When the earliest timed setting in effect ends (ISO), or null when none is timed. */
  until: string | null;
  untilMs: number | null;
  /** When the pause in effect ends (ISO); null when not paused or paused until resumed. */
  pausedUntil: string | null;
};

const read = (jobs: JobStateStore): z.infer<typeof initiativeSchema> => {
  const p = initiativeSchema.safeParse(jobs.get(INITIATIVE_JOB)?.state ?? {});
  return p.success ? p.data : { paused: null, quiet: null };
};

const live = (s: z.infer<typeof spanSchema>, nowMs: number): boolean =>
  s !== null && (s.until === null || s.until > nowMs);

/** Read the initiative state; a timed setting whose end has passed no longer counts. */
export function readInitiative(jobs: JobStateStore, nowMs: number): InitiativeNow {
  const s = read(jobs);
  const paused = live(s.paused, nowMs);
  const quiet = live(s.quiet, nowMs);
  const ends = [paused ? s.paused?.until : null, quiet ? s.quiet?.until : null].filter(
    (x): x is number => typeof x === 'number',
  );
  const untilMs = ends.length > 0 ? Math.min(...ends) : null;
  const pauseEnd = paused ? (s.paused?.until ?? null) : null;
  return {
    paused,
    quiet,
    untilMs,
    until: untilMs === null ? null : new Date(untilMs).toISOString(),
    pausedUntil: pauseEnd === null ? null : new Date(pauseEnd).toISOString(),
  };
}

/**
 * Set or clear the pause or the quiet of her initiative. `untilMs` null: until
 * changed again. Returns the state now.
 */
export function writeInitiative(
  jobs: JobStateStore,
  change: { paused?: boolean; quiet?: boolean; untilMs: number | null },
  nowMs: number,
): InitiativeNow {
  const s = read(jobs);
  const next = {
    paused:
      change.paused === undefined ? s.paused : change.paused ? { until: change.untilMs } : null,
    quiet: change.quiet === undefined ? s.quiet : change.quiet ? { until: change.untilMs } : null,
  };
  jobs.saveState(INITIATIVE_JOB, next);
  return readInitiative(jobs, nowMs);
}

const inboxSchema = z.array(
  z.object({ at: z.number(), askId: z.string(), resumed: z.array(z.string()) }),
);
const INBOX_KEEP = 100;

/** An answer given from the admin, with the commitments it opened again. */
export type AnsweredAsk = z.infer<typeof inboxSchema>[number];

/** Record an answer given outside the daemon (the admin writes, only it). */
export function recordAnswered(
  jobs: JobStateStore,
  a: { askId: string; resumed: readonly string[] },
  nowMs: number,
): void {
  const p = inboxSchema.safeParse(jobs.get(MIND_INBOX_JOB)?.state ?? []);
  const list = p.success ? p.data : [];
  const at = Math.max(nowMs, (list.at(-1)?.at ?? 0) + 1);
  list.push({ at, askId: a.askId, resumed: [...a.resumed] });
  jobs.saveState(MIND_INBOX_JOB, list.slice(-INBOX_KEEP));
}

/**
 * The answers recorded since the daemon last looked (it keeps its own cursor, so
 * the admin stays the only writer of the inbox). Marks them seen.
 */
export function takeAnswered(jobs: JobStateStore): AnsweredAsk[] {
  const p = inboxSchema.safeParse(jobs.get(MIND_INBOX_JOB)?.state ?? []);
  if (!p.success) return [];
  const c = z.number().safeParse(jobs.get(MIND_INBOX_CURSOR_JOB)?.state);
  const cursor = c.success ? c.data : 0;
  const fresh = p.data.filter((e) => e.at > cursor);
  const last = fresh.at(-1);
  if (last) jobs.saveState(MIND_INBOX_CURSOR_JOB, last.at);
  return fresh;
}
