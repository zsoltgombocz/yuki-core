import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { completeStructured } from '../src/index.js';
import { setupLlm } from './helpers.js';

const schema = z.object({ commitment: z.boolean(), what: z.string() });
const opts = { role: 'utility', purpose: 'classify', origin: 'utility' } as const;

describe('structured output', () => {
  it('sends a JSON schema and validates the reply', async () => {
    const { fake, llm } = setupLlm();
    fake.enqueue('```json\n{"commitment": true, "what": "read the lyrics"}\n```');
    const r = await completeStructured(
      llm,
      { messages: [{ role: 'user', content: 'x' }] },
      schema,
      'promise_check',
      opts,
    );
    expect(r.ok && r.value).toEqual({ commitment: true, what: 'read the lyrics' });
    expect(fake.lastRequest()?.request.responseFormat).toMatchObject({
      name: 'promise_check',
      schema: { type: 'object' },
    });
  });

  it('rejects invalid output', async () => {
    const { fake, llm } = setupLlm();
    fake.enqueue('{"commitment": "maybe"}', 'not json');
    const a = await completeStructured(llm, { messages: [] }, schema, 'x', opts);
    const b = await completeStructured(llm, { messages: [] }, schema, 'x', opts);
    expect([a.ok ? '' : a.error.code, b.ok ? '' : b.error.code]).toEqual([
      'invalid_response',
      'invalid_response',
    ]);
  });
});
