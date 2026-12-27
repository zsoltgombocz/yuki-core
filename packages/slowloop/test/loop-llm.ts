import { err, ok } from '@yuki/kernel';
import type { LlmErrorCode, LlmProvider, LlmRequest } from '@yuki/llm';

/** A scripted model for the loop tests: queued replies, recorded requests. */
export function scriptedLlm() {
  const replies: (string | { error: LlmErrorCode })[] = [];
  const requests: LlmRequest[] = [];
  const provider: LlmProvider = {
    complete: (req) => {
      requests.push(req);
      const next = replies.shift();
      if (typeof next === 'object')
        return Promise.resolve(err({ code: next.error, message: 'scripted', retryable: false }));
      return Promise.resolve(
        ok({
          content: next ?? '{"situations":[],"commitments":[],"actions":[]}',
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
    enqueue: (r: string | { error: LlmErrorCode }) => replies.push(r),
    lastRequest: () => requests.at(-1),
    requests,
  };
}
