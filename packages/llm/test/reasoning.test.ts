import { describe, expect, it } from 'vitest';
import { REASONING_RETRY_EFFORT, effortFor } from '../src/index.js';
import { setupLlm } from './helpers.js';

const opts = { role: 'chat', purpose: 'reply', origin: 'chat' } as const;
const msg = { messages: [{ role: 'user' as const, content: 'hi' }] };
const mandatory = {
  code: 'reasoning_required' as const,
  message: 'Reasoning is mandatory for this endpoint and cannot be disabled.',
  retryable: false,
};
const required = (min: 'minimal' | 'low' | 'medium' | 'high') => ({
  images: false,
  reasoning: { required: true, min_effort: min },
});

describe('reasoning effort clamping', () => {
  it('raises none (or anything below min_effort) to min_effort for models that require reasoning', () => {
    expect(effortFor(required('low'), 'none')).toBe('low');
    expect(effortFor(required('low'), 'minimal')).toBe('low');
    expect(effortFor(required('low'), 'medium')).toBe('medium');
    expect(effortFor(required('minimal'), 'none')).toBe('minimal');
    expect(
      effortFor({ images: false, reasoning: { required: false, min_effort: 'high' } }, 'none'),
    ).toBe('none');
    expect(effortFor(undefined, 'none')).toBe('none');
  });

  it('the client sends the clamped effort per model of the chain', async () => {
    // chat: anthropic/sonnet (requires reasoning) → anthropic/haiku (does not)
    const s = setupLlm({ capabilities: { 'anthropic/sonnet': required('low') } });
    s.fake.enqueueFor('anthropic/sonnet', { code: 'server', message: 'down', retryable: false });
    s.fake.enqueueFor('anthropic/haiku', 'ok');
    const r = await s.llm.complete(msg, opts);
    expect(s.fake.requests.map((x) => [x.model, x.reasoning])).toEqual([
      ['anthropic/sonnet', 'low'],
      ['anthropic/haiku', 'none'],
    ]);
    expect(r.ok && r.value.reasoningEffort).toBeUndefined();
    const t = setupLlm({ capabilities: { 'anthropic/sonnet': required('low') } });
    const ok = await t.llm.complete(msg, opts);
    expect(ok.ok && ok.value.reasoningEffort).toBe('low');
  });
});

describe('reasoning_required without a capability entry', () => {
  it('retries the same model once with the lowest effort and posts an activity log hint', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', mandatory, 'there you go');
    const r = await s.llm.complete(msg, opts);
    expect(r.ok && r.value.content).toBe('there you go');
    expect(r.ok && r.value.reasoningEffort).toBe(REASONING_RETRY_EFFORT);
    expect(s.fake.requests.map((x) => [x.model, x.reasoning])).toEqual([
      ['anthropic/sonnet', 'none'],
      ['anthropic/sonnet', 'low'],
    ]);
    expect(s.rows().map((x) => x.outcome)).toEqual(['reasoning_required', 'ok']);
    expect(s.notices).toContainEqual({
      type: 'reasoning_forced',
      role: 'chat',
      model: 'anthropic/sonnet',
      effort: 'low',
      hint: 'llm.capabilities.anthropic/sonnet.reasoning',
    });
  });

  it('never more than once: a second rejection falls back to the next model', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', mandatory, mandatory);
    s.fake.enqueueFor('anthropic/haiku', 'from haiku');
    const r = await s.llm.complete(msg, opts);
    expect(r.ok && r.value.content).toBe('from haiku');
    expect(s.fake.requests.map((x) => [x.model, x.reasoning])).toEqual([
      ['anthropic/sonnet', 'none'],
      ['anthropic/sonnet', 'low'],
      ['anthropic/haiku', 'none'],
    ]);
    expect(s.notices.filter((n) => n.type === 'reasoning_forced')).toHaveLength(1);
  });

  it('a model with a reasoning capability entry is not retried this way (the config decides)', async () => {
    const s = setupLlm({
      capabilities: {
        'anthropic/sonnet': { images: false, reasoning: { required: false, min_effort: 'low' } },
      },
    });
    s.fake.enqueueFor('anthropic/sonnet', mandatory);
    s.fake.enqueueFor('anthropic/haiku', 'from haiku');
    await s.llm.complete(msg, opts);
    expect(s.fake.requests.map((x) => x.model)).toEqual(['anthropic/sonnet', 'anthropic/haiku']);
    expect(s.notices.some((n) => n.type === 'reasoning_forced')).toBe(false);
  });

  it('reasoning text stays out of the content', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('anthropic/sonnet', { content: 'hey!', reasoning: 'plan: be warm' });
    const r = await s.llm.complete(msg, opts);
    expect(r.ok ? [r.value.content, r.value.reasoning] : []).toEqual(['hey!', 'plan: be warm']);
  });
});
