import { describe, expect, it } from 'vitest';
import { toWireBody } from '../src/index.js';
import { LLM_CONFIG, setupLlm } from './helpers.js';

const msg = { messages: [{ role: 'user' as const, content: 'hi' }] };

describe('sampling per role', () => {
  it('each role sends its configured temperature; a request can override it', async () => {
    const s = setupLlm();
    s.fake.enqueue('a', 'b', 'c');
    await s.llm.complete(msg, { role: 'chat', purpose: 'reply', origin: 'chat' });
    await s.llm.complete(msg, { role: 'utility', purpose: 'summary', origin: 'chat' });
    await s.llm.complete(
      { ...msg, temperature: 0 },
      { role: 'chat', purpose: 'check', origin: 'chat' },
    );
    expect(s.fake.requests.map((r) => r.request.temperature)).toEqual([0.95, 0.2, 0]);
    expect(s.fake.requests[0]?.request).not.toHaveProperty('topP');
  });

  it('optional top_p and penalties are sent only when configured, on fallback models too', async () => {
    const s = setupLlm({
      roles: {
        chat: {
          ...LLM_CONFIG.roles.chat,
          top_p: 0.9,
          presence_penalty: 0.4,
          frequency_penalty: 0.2,
        },
      },
    });
    s.fake.enqueueFor('anthropic/sonnet', { code: 'server', message: 'down', retryable: false });
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    await s.llm.complete(msg, { role: 'chat', purpose: 'reply', origin: 'chat' });
    for (const r of s.fake.requests)
      expect(r.request).toMatchObject({
        temperature: 0.95,
        topP: 0.9,
        presencePenalty: 0.4,
        frequencyPenalty: 0.2,
      });
    expect(s.fake.requests.map((r) => r.model)).toEqual(['anthropic/sonnet', 'anthropic/haiku']);
  });

  it('the wire body carries the sampling parameters', () => {
    const body = toWireBody(
      'm',
      { ...msg, temperature: 0.95, topP: 0.9, presencePenalty: 0.4, frequencyPenalty: 0.2 },
      'none',
      false,
    );
    expect(body).toMatchObject({
      temperature: 0.95,
      top_p: 0.9,
      presence_penalty: 0.4,
      frequency_penalty: 0.2,
    });
    expect(toWireBody('m', msg, 'none', false)).not.toHaveProperty('top_p');
  });
});

describe('per-model sampling and provider routing', () => {
  const caps = {
    'anthropic/sonnet': {
      images: true,
      sampling: { temperature: 0.7, min_p: 0.05, repetition_penalty: 1.05 },
      provider: {
        order: ['deepinfra', 'parasail'],
        allow_fallbacks: false,
        quantizations: ['fp8' as const],
      },
    },
    'anthropic/haiku': { images: false },
  };

  it("the model's overrides win over the role; the request wins over both", async () => {
    const s = setupLlm({
      capabilities: caps,
      roles: { chat: { ...LLM_CONFIG.roles.chat, min_p: 0.1, top_p: 0.8 } },
    });
    s.fake.enqueue('a', 'b');
    await s.llm.complete(msg, { role: 'chat', purpose: 'reply', origin: 'chat' });
    await s.llm.complete(
      { ...msg, temperature: 0, minP: 0.2, provider: { allow_fallbacks: true } },
      { role: 'chat', purpose: 'check', origin: 'chat' },
    );
    expect(s.fake.requests[0]?.request).toMatchObject({
      temperature: 0.7,
      topP: 0.8,
      minP: 0.05,
      repetitionPenalty: 1.05,
      provider: { order: ['deepinfra', 'parasail'], allow_fallbacks: false },
    });
    expect(s.fake.requests[1]?.request).toMatchObject({
      temperature: 0,
      minP: 0.2,
      repetitionPenalty: 1.05,
      provider: { allow_fallbacks: true },
    });
  });

  it('a fallback model gets its own settings, not the primary’s', async () => {
    const s = setupLlm({ capabilities: caps });
    s.fake.enqueueFor('anthropic/sonnet', { code: 'server', message: 'down', retryable: false });
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    await s.llm.complete(msg, { role: 'chat', purpose: 'reply', origin: 'chat' });
    const haiku = s.fake.requests.find((r) => r.model === 'anthropic/haiku');
    expect(haiku?.request.temperature).toBe(0.95);
    expect(haiku?.request).not.toHaveProperty('minP');
    expect(haiku?.request).not.toHaveProperty('provider');
  });

  it('the wire body carries min_p, repetition_penalty and provider routing', () => {
    const body = toWireBody(
      'm',
      {
        ...msg,
        minP: 0.05,
        repetitionPenalty: 1.1,
        provider: { order: ['deepinfra'], allow_fallbacks: false, quantizations: ['fp8', 'bf16'] },
      },
      'none',
      false,
    );
    expect(body).toMatchObject({
      min_p: 0.05,
      repetition_penalty: 1.1,
      provider: { order: ['deepinfra'], allow_fallbacks: false, quantizations: ['fp8', 'bf16'] },
    });
    expect(toWireBody('m', msg, 'none', false)).not.toHaveProperty('provider');
  });

  it('with routing, a request with tools only goes to endpoints that support them, unless configured off', () => {
    const tools = [{ name: 'time_now', description: 'now', parameters: { type: 'object' } }];
    // No routing (e.g. Anthropic models, whose endpoints list no temperature): nothing is required.
    expect(toWireBody('m', { ...msg, tools }, 'none', false)).not.toHaveProperty('provider');
    expect(
      toWireBody(
        'm',
        { ...msg, tools, provider: { order: ['parasail'], allow_fallbacks: false } },
        'none',
        false,
      ),
    ).toMatchObject({
      provider: { order: ['parasail'], allow_fallbacks: false, require_parameters: true },
    });
    expect(
      toWireBody(
        'm',
        { ...msg, tools, provider: { allow_fallbacks: true, require_parameters: false } },
        'none',
        false,
      ),
    ).toMatchObject({ provider: { require_parameters: false } });
    expect(
      toWireBody('m', { ...msg, provider: { allow_fallbacks: true } }, 'none', false),
    ).not.toHaveProperty('provider.require_parameters');
  });
});
