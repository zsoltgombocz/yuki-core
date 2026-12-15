import { z } from 'zod';
import { err, ok, formatWeekdayTime, localDayKey } from '@yuki/kernel';
import { canSee, effectiveOutreach, privateTo } from '@yuki/memory';
import { defineTool, toolError, type AnyTool } from '../tool.js';
import type { BuiltinDeps } from './deps.js';

/** Most pending reminders at once. */
export const MAX_PENDING_REMINDERS = 20;
const MAX_AHEAD_MS = 30 * 86_400_000;

/** schedule_once, schedule_list, schedule_cancel. */
export function scheduleTools(deps: BuiltinDeps): AnyTool[] {
  const tz = deps.config.timezone;
  const when = (d: Date): string => `${formatWeekdayTime(d, tz)} (${localDayKey(d, tz)}, ${tz})`;

  return [
    defineTool({
      name: 'schedule_once',
      description:
        'Set a reminder or wake yourself later. `at` must be ISO 8601 with offset; resolve relative or ambiguous times ' +
        'to the nearest future local time. Set requested=true only when the person explicitly asked to be reminded. ' +
        'Repeat the confirmed time from the result in your reply.',
      schema: z.strictObject({
        at: z.iso.datetime({
          offset: true,
          error: 'at must be ISO 8601 with an offset, e.g. 2026-12-11T23:30:00+01:00',
        }),
        note: z.string().min(1).max(500),
        requested: z.boolean(),
      }),
      timeoutMs: 5000,
      resultCap: 400,
      execute(args, ctx) {
        const due = new Date(args.at);
        const now = ctx.clock.nowMs();
        if (due.getTime() <= now) {
          return Promise.resolve(
            err(
              toolError(
                'time_in_past',
                `${when(due)} is not in the future (now: ${when(ctx.clock.now())})`,
              ),
            ),
          );
        }
        if (due.getTime() - now > MAX_AHEAD_MS) {
          return Promise.resolve(
            err(toolError('time_too_far', 'reminders can be at most 30 days ahead')),
          );
        }
        if (deps.reminders.countPending() >= MAX_PENDING_REMINDERS) {
          return Promise.resolve(
            err(
              toolError(
                'too_many_reminders',
                `at most ${String(MAX_PENDING_REMINDERS)} reminders can be pending`,
              ),
            ),
          );
        }
        if (args.requested && (ctx.runKind === 'slow' || ctx.turnAuthor === undefined)) {
          return Promise.resolve(
            err(
              toolError(
                'not_requested',
                'requested reminders can only be set while talking with the person who asked',
              ),
            ),
          );
        }
        // requested_by comes from the turn author, never from the model.
        const person = args.requested
          ? ctx.turnAuthor?.id
          : (ctx.turnAuthor?.id ?? ctx.subject?.id ?? deps.config.owner.person_id);
        if (person === undefined)
          return Promise.resolve(err(toolError('person_required', 'no recipient')));
        // A self reminder is self-initiated: it needs the recipient's consent (outreach).
        if (
          !args.requested &&
          effectiveOutreach(
            deps.persons.get(person)?.settings,
            person,
            deps.config.owner.person_id,
          ) === 'disabled'
        ) {
          return Promise.resolve(
            err(
              toolError(
                'outreach_disabled',
                'this person does not want messages you start yourself; only reminders they ask for',
              ),
            ),
          );
        }
        const label = ctx.taint.current();
        if (!label.ok) return Promise.resolve(err(toolError('taint_error', label.error.message)));
        if (!canSee(label.value, privateTo(person))) {
          return Promise.resolve(
            err(
              toolError('visibility', 'this reminder would carry private content to someone else'),
            ),
          );
        }
        const { id } = deps.reminders.create({
          dueAt: due,
          note: args.note,
          origin: args.requested ? 'requested' : 'self',
          ...(args.requested ? { requestedBy: person } : {}),
          personId: person,
          channel: ctx.lane,
          visibility: label.value,
          createdRunId: ctx.runId,
        });
        deps.onReminderCreated();
        deps.notify({
          type: 'reminder_created',
          id,
          dueAt: due.toISOString(),
          origin: args.requested ? 'requested' : 'self',
          runId: ctx.runId,
        });
        return Promise.resolve(ok(`Reminder ${id} set for ${when(due)}.`));
      },
    }),

    defineTool({
      name: 'schedule_list',
      description: 'List pending reminders you can see here.',
      schema: z.strictObject({}),
      timeoutMs: 5000,
      resultCap: 3000,
      execute(_args, ctx) {
        const list = deps.reminders.listVisible(ctx.audience);
        for (const r of list) ctx.taint.join(r.visibility);
        if (list.length === 0) return Promise.resolve(ok('No pending reminders.'));
        return Promise.resolve(
          ok(
            list
              .map((r) => `- ${r.id}: ${when(new Date(r.dueAt))} [${r.origin}] ${r.note}`)
              .join('\n'),
          ),
        );
      },
    }),

    defineTool({
      name: 'schedule_cancel',
      description: 'Cancel a pending reminder by id.',
      schema: z.strictObject({ id: z.string().min(1) }),
      timeoutMs: 5000,
      resultCap: 200,
      execute(args, ctx) {
        if (!deps.reminders.cancel(args.id, ctx.audience)) {
          return Promise.resolve(
            err(toolError('not_found', `no pending reminder ${args.id} here`)),
          );
        }
        deps.onReminderCreated();
        deps.notify({ type: 'reminder_cancelled', id: args.id, runId: ctx.runId });
        return Promise.resolve(ok(`Reminder ${args.id} cancelled.`));
      },
    }),
  ];
}
