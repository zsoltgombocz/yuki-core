import { createFakeClock } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { createOpenRouterBackend, toWireBody } from '../src/index.js';
import { setupLlm } from './helpers.js';

const msg = { messages: [{ role: 'user' as const, content: 'a cat' }] };
const opts = {
  role: 'background',
  purpose: 'image_generate',
  origin: 'chat',
  model: 'img/model',
} as const;

describe('a chosen model (image generation)', () => {
  it('calls exactly that model, passes images through and records the cost', async () => {
    const s = setupLlm();
    s.fake.enqueueFor('img/model', {
      costUsd: 0.04,
      images: [{ mime: 'image/png', dataBase64: 'AAAA' }],
    });
    const r = await s.llm.complete({ ...msg, modalities: ['image', 'text'] }, opts);
    expect(s.fake.requests.map((q) => q.model)).toEqual(['img/model']);
    expect(r.ok && r.value.images).toEqual([{ mime: 'image/png', dataBase64: 'AAAA' }]);
    expect(s.rows()).toEqual([
      { model: 'img/model', attempt: 1, outcome: 'ok', cost_usd: 0.04, role: 'background' },
    ]);
  });

  it('is refused when the guard would move the call to a cheaper role', async () => {
    const s = setupLlm({ onExceeded: 'downgrade' });
    s.spend(5);
    const r = await s.llm.complete(msg, { ...opts, role: 'chat' });
    expect(!r.ok && r.error.code).toBe('budget_exceeded');
    expect(s.fake.requests).toHaveLength(0);
  });

  it('is refused when the guard says no', async () => {
    const s = setupLlm({ onExceeded: 'stop' });
    s.spend(5);
    const r = await s.llm.complete(msg, opts);
    expect(!r.ok && r.error.code).toBe('budget_exceeded');
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe('OpenRouter images', () => {
  it('asks for image output on the wire and reads data-URL images only', async () => {
    expect(
      toWireBody(
        'img/model',
        { ...msg, modalities: ['image', 'text'], aspectRatio: '16:9' },
        'none',
        false,
      ),
    ).toMatchObject({ modalities: ['image', 'text'], image_config: { aspect_ratio: '16:9' } });
    const f = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: 'here',
                images: [
                  { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0K' } },
                  { type: 'image_url', image_url: { url: 'https://evil.example/x.png' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 1290, cost: 0.039 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;
    const b = createOpenRouterBackend({
      apiKey: 'k',
      baseUrl: 'https://x',
      clock: createFakeClock('2026-12-27T10:00:00Z'),
      fetch: f,
    });
    const r = await b.complete('img/model', msg, {
      signal: new AbortController().signal,
      reasoning: 'none',
    });
    expect(r.ok && r.value.images).toEqual([{ mime: 'image/png', dataBase64: 'iVBORw0K' }]);
    expect(r.ok && r.value.costUsd).toBe(0.039);
  });
});
