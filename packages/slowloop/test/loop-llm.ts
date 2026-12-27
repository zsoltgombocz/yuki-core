import { ok } from '@yuki/kernel';
import type { LlmProvider, LlmRequest } from '@yuki/llm';

/** A scripted model for the loop tests: queued replies, recorded requests. */
export function scriptedLlm() {
  const replies: string[] = [];
  const requests: LlmRequest[] = [];
  const provider: LlmProvider = {
    complete: (req) => {
      requests.push(req);
      return Promise.resolve(
        ok({
          content: replies.shift() ?? '{"situations":[],"commitments":[],"actions":[]}',
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          model: 'fake',
          latencyMs: 0,
          finishReason: 'stop' as const,
        }),
      );
    },
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    }),
  };
  return {
    provider,
    enqueue: (r: string) => replies.push(r),
    lastRequest: () => requests.at(-1),
  };
}
