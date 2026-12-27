import { z } from 'zod';
import { err, ok, type PersonId } from '@yuki/kernel';
import { defineTool, toolError, type AnyTool } from '@yuki/agent';
import type { CapabilityMind } from '../mind-port.js';

/**
 * `ask_owner`: a question to the owner, with why she asks and, optionally, the
 * promise it blocks. It is kept in her mind and delivered by her loop (a DM);
 * the answer closes it. No daily cap: a question already waiting is not asked
 * again (the store returns it), so asking twice is harmless.
 */
export function askOwnerTool(deps: {
  mind: Pick<CapabilityMind, 'ask'>;
  ownerId: PersonId;
}): AnyTool {
  return defineTool({
    name: 'ask_owner',
    description:
      'Ask the owner something only they can answer or give (a decision, access, a missing tool, a fact about them). Say why you ask; if it blocks one of your promises, give its id in blocks. It reaches them as a message from you; a question already waiting is not sent twice.',
    schema: z.strictObject({
      question: z.string().trim().min(3).max(500),
      why: z.string().trim().min(3).max(300),
      blocks: z.string().max(64).optional().describe('Id of the promise this blocks.'),
    }),
    timeoutMs: 5000,
    resultCap: 300,
    execute(args, ctx) {
      const r = deps.mind.ask(
        {
          personId: deps.ownerId,
          question: args.question,
          why: args.why,
          ...(args.blocks !== undefined ? { blocks: args.blocks } : {}),
        },
        ctx.taint,
      );
      if (!r.ok) return Promise.resolve(err(toolError(r.error.code, 'the question was not kept')));
      return Promise.resolve(
        ok(
          JSON.stringify({
            ok: true,
            id: r.value.id,
            ...(r.value.existing ? { note: 'this question is already waiting for the owner' } : {}),
          }),
        ),
      );
    },
  });
}
