import { describe, expect, it } from 'vitest';
import { setupLlm } from './helpers.js';

const msg = { messages: [{ role: 'user' as const, content: 'hi' }] };

describe('skipping chain models (output guard)', () => {
  it('a skipped model is not called; the next one answers as a fallback', async () => {
    const s = setupLlm();
    s.fake.enqueue('from the fallback');
    const r = await s.llm.complete(msg, {
      role: 'chat',
      purpose: 'reply',
      origin: 'chat',
      skipModels: ['anthropic/sonnet'],
    });
    expect(s.fake.requests.map((q) => q.model)).toEqual(['anthropic/haiku']);
    expect(r.ok && r.value).toMatchObject({ content: 'from the fallback', fallback: true });
  });

  it('with every model skipped the call fails without calling anything', async () => {
    const s = setupLlm();
    const r = await s.llm.complete(msg, {
      role: 'chat',
      purpose: 'reply',
      origin: 'chat',
      skipModels: ['anthropic/sonnet', 'anthropic/haiku'],
    });
    expect(s.fake.requests).toHaveLength(0);
    expect(!r.ok && r.error.code).toBe('all_models_failed');
    expect(!r.ok && r.error.message).toContain('skipped');
  });
});
