import { describe, expect, it } from 'vitest';
import type { LlmMessage } from '../src/index.js';
import {
  CONTEXT_MARGIN,
  contextLimitOf,
  errorForStatus,
  isTooLong,
  toWireBody,
} from '../src/index.js';
import { setupLlm } from './helpers.js';

const opts = { role: 'chat', purpose: 'reply', origin: 'chat' } as const;
const tooLong = {
  code: 'context_too_long' as const,
  message: "This endpoint's maximum context length is 32768 tokens.",
  retryable: false,
};

/** A request whose context can be rebuilt; records every limit asked for. */
function rebuildable(limit: number) {
  const asked: number[] = [];
  const rebuild = (l: number): LlmMessage[] => {
    asked.push(l);
    return [{ role: 'user', content: `context for ${String(l)}` }];
  };
  return {
    asked,
    req: {
      messages: [{ role: 'user' as const, content: 'full context' }],
      contextLimit: limit,
      rebuild,
    },
  };
}

describe('context window limits', () => {
  it('limit = max_context − max_output − 10% of the window', () => {
    expect(CONTEXT_MARGIN).toBe(0.1);
    expect(contextLimitOf({ max_context_tokens: 32_768, max_output_tokens: 4096 })).toBe(25_395);
    expect(contextLimitOf({ max_context_tokens: 200_000 })).toBe(180_000);
    expect(contextLimitOf({})).toBeUndefined();
    expect(contextLimitOf(undefined)).toBeUndefined();
  });

  it('a fallback to a smaller model rebuilds the context for that model', async () => {
    const s = setupLlm({
      capabilities: {
        'anthropic/sonnet': {
          images: true,
          max_context_tokens: 200_000,
          max_output_tokens: 32_000,
        },
        'anthropic/haiku': { images: false, max_context_tokens: 32_768, max_output_tokens: 4096 },
      },
    });
    s.fake.enqueueFor('anthropic/sonnet', {
      code: 'bad_request',
      message: 'nope',
      retryable: false,
    });
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    const { asked, req } = rebuildable(40_000);
    const r = await s.llm.complete(req, opts);
    expect(r.ok).toBe(true);
    expect(asked).toEqual([25_395]);
    const [first, second] = s.fake.requests;
    expect(first?.request.messages).toEqual([{ role: 'user', content: 'full context' }]);
    expect(second?.request.messages).toEqual([{ role: 'user', content: 'context for 25395' }]);
    expect(second?.request.maxTokens).toBe(4096);
    if (r.ok) {
      expect(r.value.contextAdjustments).toEqual([
        { model: 'anthropic/haiku', reason: 'model_limit', limitTokens: 25_395 },
      ]);
      expect(r.value.sentMessages).toEqual(second?.request.messages);
    }
    // The client-only fields never reach the backend.
    expect(second?.request).not.toHaveProperty('rebuild');
    expect(second?.request).not.toHaveProperty('contextLimit');
  });

  it('a bigger fallback keeps the context as built', async () => {
    const s = setupLlm({
      capabilities: { 'anthropic/haiku': { images: false, max_context_tokens: 200_000 } },
    });
    s.fake.enqueueFor('anthropic/sonnet', {
      code: 'bad_request',
      message: 'nope',
      retryable: false,
    });
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    const { asked, req } = rebuildable(40_000);
    const r = await s.llm.complete(req, opts);
    expect(asked).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.ok ? r.value.sentMessages : 'failed').toBeUndefined();
  });
});

describe('too-long rejection', () => {
  it('retries once on the same model with the total reduced by 30%, and tells the activity log', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', tooLong, 'fits now');
    const { asked, req } = rebuildable(40_000);
    const r = await s.llm.complete(req, opts);
    expect(r.ok && r.value.content).toBe('fits now');
    expect(asked).toEqual([28_000]);
    expect(s.fake.requests.map((x) => x.model)).toEqual(['anthropic/sonnet', 'anthropic/sonnet']);
    expect(r.ok && r.value.contextAdjustments).toEqual([
      { model: 'anthropic/sonnet', reason: 'too_long', limitTokens: 28_000 },
    ]);
    expect(s.notices).toContainEqual({
      type: 'context_reduced',
      role: 'chat',
      model: 'anthropic/sonnet',
      reason: 'too_long',
      fromTokens: 40_000,
      limitTokens: 28_000,
    });
    expect(s.rows().map((x) => x.outcome)).toEqual(['context_too_long', 'ok']);
  });

  it('never reduces more than once per call', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', tooLong, tooLong);
    s.fake.enqueueFor('anthropic/haiku', tooLong);
    const { asked, req } = rebuildable(40_000);
    const r = await s.llm.complete(req, opts);
    expect(r.ok).toBe(false);
    expect(asked).toEqual([28_000]);
    expect(s.notices.filter((n) => n.type === 'context_reduced')).toHaveLength(1);
    expect(!r.ok && r.error.contextAdjustments).toEqual([
      { model: 'anthropic/sonnet', reason: 'too_long', limitTokens: 28_000 },
    ]);
  });

  it('without a rebuild hook, a too-long request goes to the next model', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', tooLong);
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    const r = await s.llm.complete({ messages: [{ role: 'user', content: 'x' }] }, opts);
    expect(r.ok).toBe(true);
    expect(s.fake.requests.map((x) => x.model)).toEqual(['anthropic/sonnet', 'anthropic/haiku']);
  });

  it('classifies provider wording and 413 as too long', () => {
    expect(
      errorForStatus(
        400,
        "This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens",
      ).code,
    ).toBe('context_too_long');
    expect(errorForStatus(400, 'prompt is too long: 210000 tokens > 200000 maximum').code).toBe(
      'context_too_long',
    );
    expect(errorForStatus(413, 'Payload Too Large').code).toBe('context_too_long');
    expect(errorForStatus(400, 'invalid tool schema').code).toBe('bad_request');
    expect(isTooLong('context_length_exceeded')).toBe(true);
  });
});

describe('OpenRouter transforms', () => {
  it('every request body carries `transforms: []` (no middle-out compression)', () => {
    const shapes = [
      { messages: [{ role: 'user' as const, content: 'hi' }] },
      {
        messages: [{ role: 'user' as const, content: 'hi' }],
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
        maxTokens: 10,
      },
      {
        messages: [{ role: 'user' as const, content: 'hi' }],
        responseFormat: { name: 'x', schema: {} },
      },
    ];
    for (const req of shapes)
      for (const stream of [false, true])
        expect(toWireBody('anthropic/sonnet', req, 'none', stream)).toHaveProperty(
          'transforms',
          [],
        );
  });
});
