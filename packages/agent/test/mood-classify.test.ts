import { ok } from '@yuki/kernel';
import type { CallOptions, LlmProvider, LlmRequest } from '@yuki/llm';
import { describe, expect, it } from 'vitest';
import { createLlmMoodClassifier } from '../src/index.js';

function provider(reply: string): LlmProvider & { seen: { req: LlmRequest; opts: CallOptions }[] } {
  const seen: { req: LlmRequest; opts: CallOptions }[] = [];
  return {
    seen,
    complete: (req, opts) => {
      seen.push({ req, opts });
      return Promise.resolve(
        ok({
          content: reply,
          toolCalls: [],
          usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 },
          costUsd: 0,
          model: 'fake/utility',
          latencyMs: 0,
          finishReason: 'stop' as const,
        }),
      );
    },
    stream: () => {
      throw new Error('not used');
    },
  };
}

describe('mood classifier', () => {
  it('labels a reply on the utility role with structured output', async () => {
    const p = provider('{"mood":"teasing"}');
    const r = await createLlmMoodClassifier(p).classify(
      'oh so the AI does it 😏',
      new AbortController().signal,
      'run-1',
    );
    expect(r).toEqual(ok('teasing'));
    expect(p.seen[0]?.opts).toMatchObject({
      role: 'utility',
      purpose: 'mood_classify',
      runId: 'run-1',
    });
    expect(p.seen[0]?.req.responseFormat?.name).toBe('mood_label');
    expect(p.seen[0]?.req.messages.at(-1)).toEqual({
      role: 'user',
      content: 'oh so the AI does it 😏',
    });
  });

  it('"none" means no mood; an unknown label is an error', async () => {
    expect(
      await createLlmMoodClassifier(provider('{"mood":"none"}')).classify(
        'ok',
        new AbortController().signal,
      ),
    ).toEqual(ok(null));
    const bad = await createLlmMoodClassifier(provider('{"mood":"furious"}')).classify(
      'ok',
      new AbortController().signal,
    );
    expect(bad.ok).toBe(false);
  });
});
