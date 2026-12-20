import { z } from 'zod';
import { completeStructured, type LlmProvider } from '@yuki/llm';

/**
 * Checks a web search query from a private background run before it leaves
 * the host: a query naming a person or carrying personal details is refused,
 * so research on a private question never sends someone's life to a search
 * provider. Returns true when the query may go out.
 */
export type QueryCheck = (query: string, signal: AbortSignal, runId?: string) => Promise<boolean>;

const verdictSchema = z.object({ personal: z.boolean() });

/** A utility-model {@link QueryCheck}; a failed check refuses the query (fail closed). */
export function createLlmQueryCheck(llm: LlmProvider): QueryCheck {
  return async (query, signal, runId) => {
    const r = await completeStructured(
      llm,
      {
        messages: [
          {
            role: 'system',
            content:
              'You check a web search query before it is sent to a search engine. It is "personal" when it contains ' +
              "a person's name, nickname or handle, or details about a particular private person's life (their job, " +
              'school, health, family, location, plans). General topics, public figures, places, products and facts are ' +
              'not personal. Answer with JSON {"personal": true|false}.',
          },
          { role: 'user', content: query.slice(0, 400) },
        ],
        maxTokens: 20,
        temperature: 0,
      },
      verdictSchema,
      'query_check',
      {
        role: 'utility',
        purpose: 'query_check',
        origin: 'mind',
        signal,
        ...(runId !== undefined ? { runId } : {}),
      },
    );
    return r.ok && !r.value.personal;
  };
}
