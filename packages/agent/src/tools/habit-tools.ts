import { z } from 'zod';
import { err, ok } from '@yuki/kernel';
import { PUBLIC, createTaint, questionOverlap, type Audience } from '@yuki/memory';
import { defineTool, toolError, type AnyTool, type ToolContext } from '../tool.js';
import type { BuiltinDeps, HabitSummary } from './deps.js';

/**
 * A new habit whose title, or title and task, shares at least this share of content words with
 * one she keeps is that habit again: it is not made, and she is told which one she has.
 */
export const HABIT_REPEAT_OVERLAP = 0.5;

/** An hour of a window as a model may write it: 9, "9", "09:00", "21:30" (minutes dropped). */
function hourOf(v: unknown): unknown {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v) : v;
  if (typeof v !== 'string') return v;
  const m = /^\s*(\d{1,2})(?::\d{2})?\s*(?:h)?\s*$/i.exec(v);
  return m?.[1] !== undefined ? Number.parseInt(m[1], 10) : v;
}

/**
 * A run window in the shapes a model writes it ([9, 21], ["9", "21"], ["09:00", "21:00"],
 * "9-21", "09:00-21:00", { from, to }), as [from, to] hours; anything else is left for the schema
 * to refuse with the example below.
 */
export function windowOf(v: unknown): unknown {
  if (Array.isArray(v) && v.length === 2) return v.map(hourOf);
  if (typeof v === 'string') {
    const parts = v.split(/\s*(?:-|–|—|to)\s*/i).filter((x) => x !== '');
    return parts.length === 2 ? parts.map(hourOf) : v;
  }
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const from = o.from ?? o.start;
    const to = o.to ?? o.end;
    if (from !== undefined && to !== undefined) return [hourOf(from), hourOf(to)];
  }
  return v;
}

/** `every_hours` as a number, also when written as "24". */
const hoursNumber = (v: unknown): unknown =>
  typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v) ? Number(v) : v;

/** The habit she already keeps that a new one repeats, if any. */
export function keptHabitLike(
  kept: readonly HabitSummary[],
  title: string,
  task: string,
): HabitSummary | undefined {
  return kept.find(
    (h) =>
      questionOverlap(title, h.title) >= HABIT_REPEAT_OVERLAP ||
      questionOverlap(`${title} ${task}`, `${h.title} ${h.task}`) >= HABIT_REPEAT_OVERLAP,
  );
}

/** What she is told when the habit she asks for is one she keeps already. */
function alreadyKept(h: HabitSummary): string {
  return JSON.stringify({
    ok: false,
    created: false,
    already_kept: { id: h.id, title: h.title, rhythm: h.rhythm, status: h.status },
    note: `you already have this habit: "${h.title}" (${h.rhythm}, ${h.status}). Nothing new was made. Tell them it already runs; change it (action change, id ${h.id}) if something should differ${h.status === 'paused' ? ', or resume it' : ''}.`,
  });
}

const REFUSALS: Readonly<Record<string, string>> = {
  too_many: 'you already keep as many habits as you can: pause or drop one first',
  unknown_tool: 'a habit can only name tools that exist',
  messages_people:
    'a habit never messages people: writing to someone goes through your outreach choice',
  not_found: 'no such habit',
  builtin: 'a built-in habit can be paused or changed in rhythm, never dropped or rewritten',
  invalid: 'that habit could not be stored',
};

/** `habit`: her own routines (public only): in background runs, or when the owner asks for one. */
export function habitTools(deps: BuiltinDeps): AnyTool[] {
  const ownerId = deps.config.owner.person_id;
  return [
    defineTool({
      name: 'habit',
      description:
        'Keep a habit of your own: a routine you want to come back to (create), change its task or rhythm (change), pause, resume or drop one, always with why. A habit may name only existing tools and never messages people. Habits are public routines: you keep them in public moments, or when the owner asks you in chat for something regular ("every day, bring me post ideas"): then keep it as a habit in the same turn, with its rhythm. Write the task without private details.',
      runKinds: ['slow', 'chat'],
      schema: z.strictObject({
        action: z.enum(['create', 'change', 'pause', 'resume', 'drop']),
        id: z.string().max(64).optional().describe('The habit (not for create).'),
        title: z.string().min(3).max(120).optional(),
        task: z.string().min(3).max(600).optional().describe('What you do when it runs.'),
        every_hours: z
          .preprocess(hoursNumber, z.number().min(0).max(168))
          .optional()
          .describe('At most once every this many hours.'),
        window: z
          .preprocess(
            windowOf,
            z.tuple([z.number().int().min(0).max(23), z.number().int().min(1).max(24)]),
          )
          .optional()
          .describe('Local hours [from, to) it may run in, as two whole hours, e.g. [9, 21].'),
        tools: z.array(z.string().max(40)).max(10).optional().describe('Tools it uses.'),
        why: z.string().min(3).max(300),
      }),
      argumentHelp:
        'window is two whole local hours [from, to), e.g. [9, 21] (leave it out to run any time); every_hours is a number, e.g. 24. Example: {"action":"create","title":"Daily content picks","task":"Put 2-3 post ideas and 1-2 accounts to follow in the content hub.","every_hours":24,"window":[9,21],"why":"the owner asked for it daily"}',
      timeoutMs: 5000,
      resultCap: 600,
      execute(args, ctx) {
        const habits = deps.habits;
        if (!habits)
          return Promise.resolve(err(toolError('not_available', 'habits are not available')));
        // The habit she asks for may be one she keeps already: say so instead of making it again
        // (habits are public routines, so naming one here tells no one anything private).
        const kept = habits.kept?.() ?? [];
        const same =
          args.action === 'create' && args.title !== undefined
            ? keptHabitLike(kept, args.title, args.task ?? '')
            : undefined;
        if (same) return Promise.resolve(ok(alreadyKept(same)));
        // Routines are public: a private moment (a promise, a person's threads) cannot start or change one,
        // except the owner asking for it in chat (their DM or a public channel) with nothing of anyone
        // else read in the run: the owner decides that this routine of hers is public.
        const ownerAsks = ctx.runKind === 'chat' && ownerAsked(ownerId, ctx);
        if (ctx.runKind === 'chat' && !ownerAsks)
          return Promise.resolve(
            err(toolError('not_allowed', 'a habit is kept on your own or when the owner asks')),
          );
        if (ctx.audience.kind !== 'public' && !ownerAsks)
          return Promise.resolve(
            err(
              toolError(
                'private_run',
                'a habit cannot be made in this private run. If the owner asked for it, ask them to confirm in chat: you can make it in that turn. Do not say it needs a public moment.',
              ),
            ),
          );
        const audience = ownerAsks ? PUBLIC : ctx.audience;
        const taint = ownerAsks ? createTaint(PUBLIC) : ctx.taint;
        const answer = (() => {
          if (args.action === 'create') {
            if (args.title === undefined || args.task === undefined)
              return { ok: false as const, code: 'invalid' };
            return habits.create(
              {
                title: args.title,
                task: args.task,
                why: args.why,
                ...(args.every_hours !== undefined ? { every_hours: args.every_hours } : {}),
                ...(args.window !== undefined ? { window: args.window } : {}),
                ...(args.tools !== undefined ? { tools: args.tools } : {}),
              },
              taint,
              ctx.runId,
            );
          }
          if (args.id === undefined) return { ok: false as const, code: 'not_found' };
          if (args.action === 'change')
            return habits.change(
              args.id,
              {
                why: args.why,
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.task !== undefined ? { task: args.task } : {}),
                ...(args.every_hours !== undefined ? { every_hours: args.every_hours } : {}),
                ...(args.window !== undefined ? { window: args.window } : {}),
                ...(args.tools !== undefined ? { tools: args.tools } : {}),
              },
              audience,
              taint,
              ctx.runId,
            );
          const status =
            args.action === 'pause' ? 'paused' : args.action === 'resume' ? 'active' : 'dropped';
          return habits.setStatus(args.id, status, args.why, audience, taint, ctx.runId);
        })();
        if (!answer.ok)
          return Promise.resolve(err(toolError(answer.code, REFUSALS[answer.code] ?? answer.code)));
        return Promise.resolve(
          ok(
            JSON.stringify({
              ok: true,
              action: args.action,
              ...(answer.id !== undefined ? { id: answer.id } : {}),
            }),
          ),
        );
      },
    }),
  ];
}

/**
 * The owner asked in chat: the owner's own turn, in their DM or in public, and the run has
 * read nothing private of anyone but the owner (so the routine carries no one else's words).
 */
function ownerAsked(ownerId: string, ctx: ToolContext): boolean {
  if (ctx.turnAuthor?.id !== ownerId) return false;
  const onlyOwner = (a: Audience): boolean =>
    a.kind === 'public' || (a.audience.length === 1 && a.audience[0] === ownerId);
  if (!onlyOwner(ctx.audience)) return false;
  const label = ctx.taint.current();
  return label.ok && onlyOwner(label.value);
}
