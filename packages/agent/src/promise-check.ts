import { DEFAULT_PERSONA_NAME } from '@yuki/persona';
import { z } from 'zod';
import type { Result } from '@yuki/kernel';
import { completeStructured, type LlmError, type LlmProvider } from '@yuki/llm';

/** Classifier verdict on one reply. */
export type CommitmentVerdict = { commitment: boolean; what?: string | undefined };

/** Detects commitments in replies. */
export interface PromiseChecker {
  check(
    reply: string,
    signal: AbortSignal,
    runId: string,
  ): Promise<Result<CommitmentVerdict, LlmError>>;
}

const verdictSchema = z.object({
  commitment: z.boolean(),
  what: z.string().optional(),
});

/** A utility-model classifier. */
export function createLlmPromiseChecker(
  llm: LlmProvider,
  opts: { name?: string } = {},
): PromiseChecker {
  const self = opts.name ?? DEFAULT_PERSONA_NAME;
  return {
    check: (reply, signal, runId) =>
      completeStructured(
        llm,
        {
          messages: [
            {
              role: 'system',
              content:
                `You classify chat replies written by ${self}. Decide whether the reply commits ${self} to do something later ` +
                '(e.g. "I\'ll read it", "I\'ll check tomorrow", "let me look into it later"). Doing something right now in ' +
                'the reply is not a commitment, and neither is asking or telling the other person to do something (only what ' +
                `${self} herself will do counts). Answer with JSON {"commitment": boolean, "what": short description}.`,
            },
            { role: 'user', content: reply },
          ],
          maxTokens: 120,
          temperature: 0,
        },
        verdictSchema,
        'commitment_check',
        { role: 'utility', purpose: 'promise_check', origin: 'utility', runId, signal },
      ),
  };
}
