import { err, ok, type PersonId, type Result } from '@yuki/kernel';
import { toolError, type ToolContext, type ToolFailure } from '@yuki/agent';

/**
 * Tools that spend money or fill her folder (`image_generate`, `download`,
 * the X tools): in a conversation only on the owner's own turn (in a channel,
 * a stream chat, web talk or voice anyone else's turn is refused). A message
 * she starts herself counts as the owner's turn when it goes to the owner
 * alone: she is talking to the owner, privately. Her background runs may use
 * them. The budget guard and the media limits still apply.
 */
export function ownerTurnOnly(
  ctx: Pick<ToolContext, 'runKind' | 'turnAuthor' | 'subject' | 'audience'>,
  ownerId: PersonId,
): Result<void, ToolFailure> {
  if (ctx.runKind === 'slow') return ok(undefined);
  if (ctx.turnAuthor?.id === ownerId) return ok(undefined);
  if (
    ctx.runKind === 'proactive' &&
    ctx.subject?.id === ownerId &&
    ctx.audience.kind === 'private' &&
    ctx.audience.audience.length === 1 &&
    ctx.audience.audience[0] === ownerId
  )
    return ok(undefined);
  return err(toolError('not_allowed', 'only the owner can ask for this in a conversation'));
}
