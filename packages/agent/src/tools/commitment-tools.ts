import { z } from 'zod';
import { err, ok, type Result } from '@yuki/kernel';
import {
  defineTool,
  toolError,
  type AnyTool,
  type ToolContext,
  type ToolFailure,
} from '../tool.js';
import type { BuiltinDeps } from './deps.js';

/** Models sometimes pass an id with the brackets the context shows it in. */
export const cleanId = (id: string): string => id.trim().replace(/^\[|\]$/g, '');

const LEGACY_PREFIX = 'memories:';

/**
 * Whether this run may finish or move a commitment: background runs may; in a
 * conversation only the owner's own turn (she does the work on the spot and
 * gives it in the reply). Anywhere else the work goes out through her loop.
 */
export function mayWork(deps: BuiltinDeps, ctx: ToolContext): boolean {
  if (ctx.runKind === 'slow') return true;
  return ctx.runKind === 'chat' && ctx.turnAuthor?.id === deps.config.owner.person_id;
}

const notHere = (): ToolFailure =>
  toolError(
    'not_allowed',
    'finish promises in your background work (or on the spot with the owner); here give it in your reply and close it with promise_done',
  );

/**
 * Finish the work of a commitment: the deliverable (title and the result
 * itself) is kept in her mind, linked to the commitment, which becomes
 * fulfilled. A commitment mirrored from an older promise row closes that row
 * too. In a conversation with the owner the work counts as given in this reply.
 */
export function fulfilCommitment(
  deps: BuiltinDeps,
  ctx: ToolContext,
  rawId: string,
  work: { title: string; body: string },
): Result<string, ToolFailure> {
  const mind = deps.commitments;
  if (!mind) return err(toolError('not_available', 'your promises are not kept in your mind here'));
  if (!mayWork(deps, ctx)) return err(notHere());
  const id = cleanId(rawId);
  const node =
    mind.get(id, ctx.audience) ?? mind.byLegacyRef(`${LEGACY_PREFIX}${id}`, ctx.audience);
  if (node?.type !== 'commitment') return err(toolError('not_found', `no promise ${id} here`));
  if (node.status === 'fulfilled' || node.status === 'delivered')
    return ok(`Promise ${node.id} is already done; nothing more to record.`);
  const r = mind.fulfil(node.id, work, ctx.taint);
  if (!r.ok) return err(toolError(r.error.code, r.error.message));
  // The older promise row goes along (the mirror keeps the commitment fulfilled).
  if (node.legacyRef?.startsWith(LEGACY_PREFIX) === true) {
    const u = deps.memories.update(
      node.legacyRef.slice(LEGACY_PREFIX.length),
      { status: 'done' },
      ctx.audience,
      ctx.taint,
      { runId: ctx.runId, reason: 'the work is done' },
    );
    if (!u.ok) deps.logger.warn({ code: u.error.code, id: node.id }, 'promise row not closed');
  }
  if (ctx.runKind === 'chat') {
    const d = mind.markDelivered([r.value.deliverableId], ctx.runId, ctx.taint);
    if (!d.ok) deps.logger.warn({ code: d.error.code, id: node.id }, 'work not marked given');
    return ok(
      `Done and kept (${r.value.deliverableId}). It counts as given in this reply: put the result in it.`,
    );
  }
  return ok(
    `Done and kept (${r.value.deliverableId}); it is handed over to them at the next good moment.`,
  );
}

/** commitment_fulfil and commitment_update: her promises in the mind. */
export function commitmentTools(deps: BuiltinDeps): AnyTool[] {
  return [
    defineTool({
      name: 'commitment_fulfil',
      description:
        'You finished the work you promised someone: give the promise id, a short title and in body the finished result itself (the list, the text, the answer, the link to your picture), exactly what they should get. It is kept and handed over to them. Only call this when the work is really done.',
      schema: z.strictObject({
        id: z.string().min(1).max(80),
        title: z.string().trim().min(1).max(120),
        body: z.string().trim().min(1).max(4000),
      }),
      timeoutMs: 5000,
      resultCap: 300,
      runKinds: ['slow', 'chat'],
      execute(args, ctx) {
        return Promise.resolve(
          fulfilCommitment(deps, ctx, args.id, { title: args.title, body: args.body }),
        );
      },
    }),
    defineTool({
      name: 'commitment_update',
      description:
        'Say where a promise stands: in_progress when you started and will go on later, waiting when it waits on someone (say on what in note; a question only the owner can answer goes with ask_owner and blocks).',
      schema: z.strictObject({
        id: z.string().min(1).max(80),
        status: z.enum(['in_progress', 'waiting']),
        note: z.string().trim().max(300).optional(),
      }),
      timeoutMs: 5000,
      resultCap: 300,
      runKinds: ['slow', 'chat'],
      execute(args, ctx) {
        const mind = deps.commitments;
        if (!mind)
          return Promise.resolve(
            err(toolError('not_available', 'your promises are not kept in your mind here')),
          );
        if (!mayWork(deps, ctx)) return Promise.resolve(err(notHere()));
        const id = cleanId(args.id);
        const node =
          mind.get(id, ctx.audience) ?? mind.byLegacyRef(`${LEGACY_PREFIX}${id}`, ctx.audience);
        if (node?.type !== 'commitment')
          return Promise.resolve(err(toolError('not_found', `no promise ${id} here`)));
        // An older promise row keeps its waiting flag in step (its mirror would undo the move otherwise).
        if (node.legacyRef?.startsWith(LEGACY_PREFIX) === true)
          deps.promiseStates?.update(node.legacyRef.slice(LEGACY_PREFIX.length), {
            waitingOnOther: args.status === 'waiting',
          });
        const r = mind.transition(
          node.id,
          args.status,
          {
            runId: ctx.runId,
            ...(args.note !== undefined && args.note !== '' ? { reason: args.note } : {}),
          },
          ctx.taint,
        );
        if (!r.ok) return Promise.resolve(err(toolError(r.error.code, r.error.message)));
        return Promise.resolve(ok(`Promise ${node.id}: ${r.value.status}.`));
      },
    }),
  ];
}
