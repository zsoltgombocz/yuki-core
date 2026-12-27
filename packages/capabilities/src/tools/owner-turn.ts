import { err, ok, type PersonId, type Result } from '@yuki/kernel';
import { toolError, type ToolContext, type ToolFailure } from '@yuki/agent';

/**
 * Tools that spend money or fill her folder (`image_generate`, `download`):
 * in a conversation only on the owner's own turn (in a channel, a stream
 * chat, web talk or voice anyone else's turn is refused); her background
 * runs may use them. The budget guard and the media limits still apply.
 */
export function ownerTurnOnly(
  ctx: Pick<ToolContext, 'runKind' | 'turnAuthor'>,
  ownerId: PersonId,
): Result<void, ToolFailure> {
  if (ctx.runKind === 'slow') return ok(undefined);
  if (ctx.turnAuthor?.id === ownerId) return ok(undefined);
  return err(toolError('not_allowed', 'only the owner can ask for this in a conversation'));
}
