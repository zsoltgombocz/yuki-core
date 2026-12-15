import { flushMicrotasks } from '@yuki/kernel';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { llmError, type LlmProvider, type ModelBackend } from '../src/index.js';
import { ask, setupLlm } from './helpers.js';

const chat = { role: 'chat', purpose: 'reply', origin: 'chat' } as const;

describe('fallback chains', () => {
  it.each([
    ['429', llmError('rate_limited', 'slow down', { status: 429 })],
    ['5xx', llmError('server', 'bad gateway', { status: 502 })],
    ['timeout', llmError('timeout', 'timed out', { status: 408 })],
  ])(
    'on %s retries twice, then uses the next model and records every attempt',
    async (_n, error) => {
      const { fake, llm, rows, clock, notices } = setupLlm();
      fake
        .enqueueFor('anthropic/sonnet', error, error, error)
        .enqueueFor('anthropic/haiku', 'hello from haiku');
      const p = llm.complete(ask, chat);
      await clock.advanceAsync(10_000);
      const r = await p;
      expect(r.ok && r.value).toMatchObject({
        content: 'hello from haiku',
        model: 'anthropic/haiku',
      });
      expect(rows().map((x) => [x.model, x.attempt, x.outcome])).toEqual([
        ['anthropic/sonnet', 1, error.code],
        ['anthropic/sonnet', 2, error.code],
        ['anthropic/sonnet', 3, error.code],
        ['anthropic/haiku', 1, 'ok'],
      ]);
      expect(notices).toContainEqual(
        expect.objectContaining({
          type: 'fallback',
          from: 'anthropic/sonnet',
          to: 'anthropic/haiku',
        }),
      );
    },
  );

  it('does not retry a bad request but still falls back', async () => {
    const { fake, llm, rows } = setupLlm();
    fake.enqueueFor(
      'anthropic/sonnet',
      llmError('bad_request', 'tools unsupported', { status: 400 }),
    );
    const r = await llm.complete(ask, chat);
    expect(r.ok && r.value.model).toBe('anthropic/haiku');
    expect(rows().map((x) => x.outcome)).toEqual(['bad_request', 'ok']);
  });

  it('stops on auth errors', async () => {
    const { fake, llm, rows } = setupLlm();
    fake.enqueue(llmError('auth', 'bad key', { status: 401 }));
    const r = await llm.complete(ask, chat);
    expect(r.ok ? '' : r.error.code).toBe('auth');
    expect(rows()).toHaveLength(1);
  });

  it('reports all_models_failed when the chain is exhausted', async () => {
    const { fake, llm, clock } = setupLlm();
    fake.respond(() => llmError('server', 'down', { status: 503 }));
    const p = llm.complete(ask, chat);
    await clock.advanceAsync(60_000);
    const r = await p;
    expect(r.ok ? '' : r.error.code).toBe('all_models_failed');
  });

  it('records the cost from the provider, else from the price table', async () => {
    const { fake, llm, rows } = setupLlm();
    fake.enqueue(
      { content: 'a', costUsd: 0.0123 },
      { content: 'b', usage: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 } },
    );
    await llm.complete(ask, chat);
    const second = await llm.complete(ask, chat);
    expect(second.ok && second.value.costUsd).toBe(3);
    expect(rows().map((r) => r.cost_usd)).toEqual([0.0123, 3]);
  });
});

describe('retries and timing', () => {
  it('honors Retry-After without real waiting', async () => {
    const { fake, llm, clock } = setupLlm();
    fake.enqueueFor(
      'anthropic/sonnet',
      llmError('rate_limited', 'x', { status: 429, retryAfterMs: 7000 }),
      'ok now',
    );
    let done = false;
    const p = llm.complete(ask, chat).then((r) => {
      done = true;
      return r;
    });
    await clock.advanceAsync(6999);
    expect(done).toBe(false);
    expect(fake.requests).toHaveLength(1);
    await clock.advanceAsync(1);
    const r = await p;
    expect(r.ok && r.value.model).toBe('anthropic/sonnet');
  });

  it('skips to the next model when Retry-After is too long', async () => {
    const { fake, llm } = setupLlm();
    fake.enqueueFor('anthropic/sonnet', llmError('rate_limited', 'x', { retryAfterMs: 3_600_000 }));
    const r = await llm.complete(ask, chat);
    expect(r.ok && r.value.model).toBe('anthropic/haiku');
  });

  it('uses exponential backoff with jitter', async () => {
    const { fake, llm, clock } = setupLlm({ random: () => 0.25 });
    const e = llmError('server', 'x');
    fake.enqueueFor('anthropic/sonnet', e, e, 'third time');
    const p = llm.complete(ask, chat);
    // first wait: 1000 + 250, second: 2000 + 500
    await clock.advanceAsync(1249);
    expect(fake.requests).toHaveLength(1);
    await clock.advanceAsync(1);
    expect(fake.requests).toHaveLength(2);
    await clock.advanceAsync(2499);
    expect(fake.requests).toHaveLength(2);
    await clock.advanceAsync(1);
    expect((await p).ok).toBe(true);
  });

  it('times out a hanging request with the injected clock', async () => {
    const hanging: ModelBackend = {
      complete: (_m, _r, o) =>
        new Promise((resolve) => {
          o.signal.addEventListener('abort', () => {
            resolve({ ok: false, error: llmError('aborted', 'aborted') });
          });
        }),
      // eslint-disable-next-line @typescript-eslint/no-empty-function -- the stream is never used here
      stream: async function* () {},
    };
    const { llm, clock, rows } = setupLlm({ backend: hanging });
    const p = llm.complete(ask, { role: 'utility', purpose: 'x', origin: 'utility' });
    await flushMicrotasks();
    await clock.advanceAsync(60_000 * 3 + 10_000);
    const r = await p;
    expect(r.ok ? '' : r.error.message).toMatch(/last: timeout/);
    expect(rows().map((x) => x.outcome)).toEqual(['timeout', 'timeout', 'timeout']);
  });

  it('a caller abort stops immediately', async () => {
    const { fake, llm } = setupLlm();
    fake.enqueue('never');
    const ac = new AbortController();
    ac.abort();
    const r = await llm.complete(ask, { ...chat, signal: ac.signal });
    expect(r.ok ? '' : r.error.code).toBe('aborted');
  });
});

describe('reasoning effort per role', () => {
  it('sends none for chat and the configured effort for background', async () => {
    const { fake, llm } = setupLlm();
    await llm.complete(ask, chat);
    await llm.complete(ask, { role: 'background', purpose: 'heartbeat', origin: 'slow_loop' });
    expect(fake.requests.map((r) => r.reasoning)).toEqual(['none', 'low']);
  });
});

describe('streaming', () => {
  it('streams text and a final response through the guard', async () => {
    const { fake, llm, rows } = setupLlm();
    fake.enqueue('one two three');
    const parts: string[] = [];
    let model = '';
    for await (const c of llm.stream(ask, chat)) {
      if (c.type === 'text') parts.push(c.text);
      if (c.type === 'done') model = c.response.model;
    }
    expect(parts.join('')).toBe('one two three');
    expect(model).toBe('anthropic/sonnet');
    expect(rows()).toHaveLength(1);
  });

  it('falls back before the first chunk', async () => {
    const { fake, llm } = setupLlm();
    fake
      .enqueueFor('anthropic/sonnet', llmError('server', 'down'))
      .enqueueFor('anthropic/haiku', 'fallback');
    const chunks = [];
    for await (const c of llm.stream(ask, chat)) chunks.push(c);
    expect(chunks.at(-1)).toMatchObject({ type: 'done', response: { model: 'anthropic/haiku' } });
  });
});

describe('the guard cannot be bypassed', () => {
  it('a backend is not an LlmProvider, so it cannot be handed to tools', () => {
    expectTypeOf<ModelBackend>().not.toExtend<LlmProvider>();
  });

  it('the client exposes no backend', () => {
    const { llm } = setupLlm();
    expect(Object.keys(llm).sort()).toEqual(['complete', 'stream']);
  });
});

describe('images and model capabilities', () => {
  it('sends images natively to image models and as text to text-only fallbacks', async () => {
    const { llm, fake, clock } = setupLlm();
    const down = llmError('server', 'down', { status: 502 });
    fake.enqueueFor('anthropic/sonnet', down, down, down).enqueueFor('anthropic/haiku', 'ok');
    const p = llm.complete(
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              {
                type: 'image',
                mime: 'image/png',
                dataBase64: 'AAAA',
                fallbackText: '[image: a cat]',
              },
            ],
          },
        ],
      },
      chat,
    );
    await clock.advanceAsync(10_000);
    expect((await p).ok).toBe(true);
    const sent = fake.requests.map((q) => [q.model, q.request.messages[0]?.content]);
    expect(sent[0]?.[1]).toContainEqual(expect.objectContaining({ type: 'image' }));
    expect(sent.at(-1)).toEqual([
      'anthropic/haiku',
      [
        { type: 'text', text: 'look' },
        { type: 'text', text: '[image: a cat]' },
      ],
    ]);
  });
});
