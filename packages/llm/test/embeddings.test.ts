import { createFakeClock, createNullLogger } from '@yuki/kernel';
import type { LlmCallInput } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createOpenAiEmbedder } from '../src/index.js';

function setup(
  opts: { status?: number; spent?: number; pastBudget?: (purpose: string) => boolean } = {},
) {
  const calls: LlmCallInput[] = [];
  const bodies: unknown[] = [];
  const embedder = createOpenAiEmbedder({
    apiKey: 'k',
    baseUrl: 'https://embed.example/v1/',
    model: 'text-embedding-3-small',
    dimensions: 3,
    usdPerMtok: 0.02,
    calls: { record: (c) => (calls.push(c), 'id') },
    budget: { status: () => ({ spentUsd: opts.spent ?? 0, dailyUsd: 1 }) as never },
    ...(opts.pastBudget ? { pastBudget: opts.pastBudget } : {}),
    clock: createFakeClock('2026-12-21T10:00:00.000Z'),
    logger: createNullLogger(),
    fetch: (url, init) => {
      bodies.push({
        url,
        body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as unknown,
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1, 0] },
              { index: 0, embedding: [1, 0, 0] },
            ],
            usage: { prompt_tokens: 500_000 },
          }),
          { status: opts.status ?? 200 },
        ),
      );
    },
  });
  return { embedder, calls, bodies };
}

describe('the OpenAI-compatible embedder', () => {
  it('returns vectors in order and records the call with its cost', async () => {
    const s = setup();
    const r = await s.embedder.embed(['a', 'b'], 'recall_index');
    expect(r.ok && r.value.map((x) => [...x])).toEqual([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    expect(s.bodies).toEqual([
      {
        url: 'https://embed.example/v1/embeddings',
        body: { model: 'text-embedding-3-small', input: ['a', 'b'], dimensions: 3 },
      },
    ]);
    expect(s.calls).toMatchObject([
      {
        role: 'embedding',
        purpose: 'recall_index',
        inputTokens: 500_000,
        costUsd: 0.01,
        outcome: 'ok',
      },
    ]);
  });

  it('is refused once the day is spent, and an http error is recorded', async () => {
    const spent = setup({ spent: 1 });
    expect(await spent.embedder.embed(['a'], 'recall_query')).toMatchObject({
      ok: false,
      error: { code: 'budget_exceeded' },
    });
    expect(spent.bodies).toEqual([]);
    const failing = setup({ status: 401 });
    expect(await failing.embedder.embed(['a'], 'recall_query')).toMatchObject({
      ok: false,
      error: { code: 'auth' },
    });
    expect(failing.calls).toMatchObject([{ outcome: 'error', error: 'http 401' }]);
  });

  it('lets a purpose it is told about through a spent day, still recorded with its cost', async () => {
    const s = setup({ spent: 1, pastBudget: (p) => p === 'output_guard' });
    const r = await s.embedder.embed(['a', 'b'], 'output_guard');
    expect(r.ok).toBe(true);
    expect(s.calls).toMatchObject([{ purpose: 'output_guard', costUsd: 0.01, outcome: 'ok' }]);
    expect(await s.embedder.embed(['a'], 'recall_query')).toMatchObject({
      ok: false,
      error: { code: 'budget_exceeded' },
    });
  });
});
