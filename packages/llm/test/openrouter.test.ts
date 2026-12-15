import { createFakeClock } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  createOpenRouterBackend,
  errorForStatus,
  parseRetryAfter,
  toWireBody,
  toWireReasoning,
} from '../src/index.js';

const clock = createFakeClock('2026-12-11T09:00:00Z');
const opts = () => ({ signal: new AbortController().signal, reasoning: 'none' as const });

function stubFetch(responses: (() => Response)[]) {
  const bodies: unknown[] = [];
  const headers: Record<string, string>[] = [];
  const f = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}'));
    headers.push(init?.headers as Record<string, string>);
    const next = responses.shift();
    if (!next) throw new Error('no stub response');
    return next();
  }) as typeof fetch;
  return { f, bodies, headers };
}

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extra },
  });

describe('OpenRouter wire format', () => {
  it('maps messages, tools, structured output, images and reasoning', () => {
    const body = toWireBody(
      'anthropic/claude-sonnet-5.5',
      {
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'core', cacheBreakpoint: true },
              { type: 'text', text: 'now' },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', mime: 'image/png', dataBase64: 'AAA' },
            ],
          },
          {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c1', name: 'time_now', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'c1', content: '"10:00"' },
        ],
        tools: [{ name: 'time_now', description: 'time', parameters: { type: 'object' } }],
        responseFormat: { name: 'out', schema: { type: 'object' } },
        maxTokens: 500,
      },
      'none',
      false,
    );
    expect(body).toMatchObject({
      model: 'anthropic/claude-sonnet-5.5',
      reasoning: { enabled: false },
      max_tokens: 500,
      tool_choice: 'auto',
      tools: [{ type: 'function', function: { name: 'time_now' } }],
      response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true } },
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'core', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: 'now' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
          ],
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'time_now', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: '"10:00"' },
      ],
    });
  });

  it('adds cache_control only for Anthropic models and sends effort otherwise', () => {
    const body = toWireBody(
      'deepseek/flash',
      {
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'core', cacheBreakpoint: true }] },
        ],
      },
      'low',
      false,
    ) as { messages: { content: Record<string, unknown>[] }[]; reasoning: unknown };
    expect(body.messages[0]?.content[0]).not.toHaveProperty('cache_control');
    expect(body.reasoning).toEqual({ effort: 'low' });
  });
});

describe('OpenRouter backend', () => {
  it('parses content, tool calls, usage and cost', async () => {
    const { f, headers } = stubFetch([
      () =>
        json({
          model: 'anthropic/claude-sonnet-5.5',
          provider: 'Anthropic',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'x', arguments: '{"a":1}' } },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 8,
            prompt_tokens_details: { cached_tokens: 100 },
            cost: 0.0004,
          },
        }),
    ]);
    const b = createOpenRouterBackend({
      apiKey: 'sk-or-test',
      baseUrl: 'https://openrouter.ai/api/v1/',
      clock,
      fetch: f,
    });
    const r = await b.complete(
      'anthropic/claude-sonnet-5.5',
      { messages: [{ role: 'user', content: 'hi' }] },
      opts(),
    );
    expect(r.ok && r.value).toEqual({
      content: '',
      toolCalls: [{ id: 'c1', name: 'x', arguments: '{"a":1}' }],
      usage: { inputTokens: 120, cachedInputTokens: 100, outputTokens: 8 },
      costUsd: 0.0004,
      model: 'anthropic/claude-sonnet-5.5',
      provider: 'Anthropic',
      finishReason: 'tool_calls',
    });
    expect(headers[0]?.authorization).toBe('Bearer sk-or-test');
  });

  it('maps 429 with Retry-After', async () => {
    const { f } = stubFetch([
      () => json({ error: { code: 429, message: 'rate limited' } }, 429, { 'retry-after': '12' }),
    ]);
    const b = createOpenRouterBackend({
      apiKey: 'k',
      baseUrl: 'https://x/api/v1',
      clock,
      fetch: f,
    });
    const r = await b.complete('m', { messages: [] }, opts());
    expect(r.ok ? undefined : r.error).toMatchObject({
      code: 'rate_limited',
      retryable: true,
      retryAfterMs: 12_000,
      status: 429,
    });
  });

  it.each([
    [502, 'server', true],
    [503, 'server', true],
    [408, 'timeout', true],
    [400, 'bad_request', false],
    [401, 'auth', false],
    [402, 'payment', false],
  ])('maps HTTP %d to %s', async (status, code, retryable) => {
    const { f } = stubFetch([() => json({ error: { code: status, message: 'x' } }, status)]);
    const b = createOpenRouterBackend({ apiKey: 'k', baseUrl: 'https://x', clock, fetch: f });
    const r = await b.complete('m', { messages: [] }, opts());
    expect(r.ok ? undefined : r.error).toMatchObject({ code, retryable });
  });

  it('detects errors inside a 200 response', async () => {
    const { f } = stubFetch([
      () =>
        json({
          choices: [
            {
              finish_reason: 'error',
              error: { code: 502, message: 'provider died' },
              message: { content: 'par' },
            },
          ],
        }),
    ]);
    const b = createOpenRouterBackend({ apiKey: 'k', baseUrl: 'https://x', clock, fetch: f });
    const r = await b.complete('m', { messages: [] }, opts());
    expect(r.ok ? undefined : r.error).toMatchObject({ code: 'server', message: 'provider died' });
  });

  it('maps network failures', async () => {
    const f = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const b = createOpenRouterBackend({ apiKey: 'k', baseUrl: 'https://x', clock, fetch: f });
    const r = await b.complete('m', { messages: [] }, opts());
    expect(r.ok ? undefined : r.error).toMatchObject({ code: 'network', retryable: true });
  });

  it('parses an SSE stream with comments, tool deltas and final usage', async () => {
    const sse = [
      ': OPENROUTER PROCESSING',
      'data: {"choices":[{"delta":{"content":"Hel"}}]}',
      'data: {"choices":[{"delta":{"content":"lo"}}]}',
      'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"cost":0.001},"model":"m2","provider":"DeepInfra"}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    const { f } = stubFetch([
      () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ]);
    const b = createOpenRouterBackend({ apiKey: 'k', baseUrl: 'https://x', clock, fetch: f });
    const chunks = [];
    for await (const c of b.stream('m', { messages: [] }, opts())) chunks.push(c);
    expect(chunks.flatMap((c) => (c.type === 'text' ? [c.text] : []))).toEqual(['Hel', 'lo']);
    expect(chunks.at(-1)).toMatchObject({
      type: 'done',
      response: {
        content: 'Hello',
        model: 'm2',
        provider: 'DeepInfra',
        costUsd: 0.001,
        usage: { inputTokens: 5, outputTokens: 2 },
      },
    });
  });

  it('parses Retry-After dates', () => {
    expect(
      parseRetryAfter('Fri, 11 Dec 2026 09:00:30 GMT', Date.parse('2026-12-11T09:00:00Z')),
    ).toBe(30_000);
    expect(parseRetryAfter(null, 0)).toBeUndefined();
  });
});

describe('reasoning on the wire', () => {
  it('classifies "reasoning is mandatory" as reasoning_required; minimal is sent as an effort', () => {
    expect(
      errorForStatus(400, 'Reasoning is mandatory for this endpoint and cannot be disabled.'),
    ).toMatchObject({ code: 'reasoning_required', retryable: false });
    expect(errorForStatus(400, 'bad tool schema').code).toBe('bad_request');
    expect(toWireReasoning('minimal')).toEqual({ effort: 'minimal' });
    expect(toWireReasoning('none')).toEqual({ enabled: false });
  });

  it('reasoning text is kept apart from the content (complete and stream)', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":"He asked about coffee, I should "}}]}',
      'data: {"choices":[{"delta":{"reasoning":"react first."}}]}',
      'data: {"choices":[{"delta":{"content":"ooh already"}}]}',
      'data: {"choices":[{"delta":{"content":" caffeinated?"},"finish_reason":"stop"}]}',
      'data: [DONE]',
      '',
    ].join('\n\n');
    const { f } = stubFetch([
      () =>
        json({
          choices: [
            {
              message: { content: 'ooh already caffeinated?', reasoning: 'secret plan' },
              finish_reason: 'stop',
            },
          ],
        }),
      () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    ]);
    const b = createOpenRouterBackend({ apiKey: 'k', baseUrl: 'https://x', clock, fetch: f });
    const r = await b.complete('m', { messages: [] }, opts());
    expect(r.ok ? r.value : undefined).toMatchObject({
      content: 'ooh already caffeinated?',
      reasoning: 'secret plan',
    });
    const chunks = [];
    for await (const c of b.stream('m', { messages: [] }, opts())) chunks.push(c);
    const text = chunks.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
    expect(text).toBe('ooh already caffeinated?');
    expect(chunks.at(-1)).toMatchObject({
      type: 'done',
      response: {
        content: 'ooh already caffeinated?',
        reasoning: 'He asked about coffee, I should react first.',
      },
    });
  });
});
