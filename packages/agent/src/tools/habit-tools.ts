import { z } from 'zod';
import { err, ok } from '@yuki/kernel';
import { PUBLIC, createTaint, type Audience } from '@yuki/memory';
import { defineTool, toolError, type AnyTool, type ToolContext } from '../tool.js';
import type { BuiltinDeps } from './deps.js';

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
          .number()
          .min(0)
          .max(168)
          .optional()
          .describe('At most once every this many hours.'),
        window: z
          .tuple([z.number().int().min(0).max(23), z.number().int().min(1).max(24)])
          .optional()
          .describe('Local hours [from, to) it may run in.'),
        tools: z.array(z.string().max(40)).max(10).optional().describe('Tools it uses.'),
        why: z.string().min(3).max(300),
      }),
      timeoutMs: 5000,
      resultCap: 400,
      execute(args, ctx) {
        const habits = deps.habits;
        if (!habits)
          return Promise.resolve(err(toolError('not_available', 'habits are not available')));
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
              toolError('private_run', 'habits are public routines: keep them in a public moment'),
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
