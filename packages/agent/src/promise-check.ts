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
export function createLlmPromiseChecker(llm: LlmProvider): PromiseChecker {
  return {
    check: (reply, signal, runId) =>
      completeStructured(
        llm,
        {
          messages: [
            {
              role: 'system',
              content:
                'You classify chat replies written by Yuki. Decide whether the reply commits Yuki to do something later ' +
                '(e.g. "I\'ll read it", "I\'ll check tomorrow", "let me look into it later"). Doing something right now in ' +
                'the reply is not a commitment. Answer with JSON {"commitment": boolean, "what": short description}.',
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
