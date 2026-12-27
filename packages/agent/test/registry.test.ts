import { PUBLIC } from '@yuki/memory';
import { ok } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TRUNCATED_MARKER, createToolRegistry, defineTool } from '../src/index.js';
import { setup } from './helpers.js';

describe('tool registry', () => {
  it('exposes JSON Schema definitions per run kind', () => {
    const { registry } = setup();
    const chat = registry.definitions('chat').map((d) => d.name);
    expect(chat).toEqual(
      expect.arrayContaining([
        'web_search',
        'web_fetch',
        'memory_search',
        'remember',
        'memory_update',
        'forget',
        'promise_add',
        'promise_done',
        'today_log',
        'journal_write',
        'notes_read',
        'notes_write',
        'schedule_once',
        'schedule_list',
        'schedule_cancel',
        'send_message',
        'propose_change',
        'time_now',
      ]),
    );
    expect(chat).not.toContain('shell');
    const remember = registry.definitions('chat').find((d) => d.name === 'remember');
    expect(remember?.parameters).toMatchObject({
      type: 'object',
      properties: { kind: { enum: expect.any(Array) } },
    });
  });

  it('returns structured errors for invalid arguments', async () => {
    const { call, ctx } = setup();
    const bad = await call('remember', { kind: 'gossip', content: '' }, ctx(PUBLIC));
    expect(bad.ok).toBe(false);
    expect(JSON.parse(bad.content)).toEqual({
      error: {
        code: 'invalid_arguments',
        message: 'arguments do not match the schema',
        details: expect.arrayContaining([
          expect.objectContaining({ path: 'kind' }),
          expect.objectContaining({ path: 'content' }),
        ]),
      },
    });
  });

  it('returns structured errors for broken JSON and unknown tools', async () => {
    const { registry, ctx } = setup();
    const broken = await registry.call('time_now', '{not json', ctx(PUBLIC));
    expect(JSON.parse(broken.content).error.code).toBe('invalid_arguments');
    const unknown = await registry.call('rm_rf', '{}', ctx(PUBLIC));
    expect(JSON.parse(unknown.content).error.code).toBe('unknown_tool');
  });

  it('records every call with redacted arguments', async () => {
    const { call, ctx, toolRows } = setup();
    await call(
      'web_fetch',
      { url: 'https://example.com/?key=sk-or-v1-0123456789abcdef0123456789' },
      ctx(PUBLIC),
    );
    const [row] = toolRows();
    expect(row?.tool).toBe('web_fetch');
    expect(row?.args_json_redacted).not.toContain('sk-or-v1-0123456789abcdef0123456789');
  });

  it('truncates large results with a marker and times out slow tools', async () => {
    const s = setup();
    const registry = createToolRegistry({
      tools: [
        defineTool({
          name: 'big',
          description: 'x',
          schema: z.object({}),
          timeoutMs: 1000,
          resultCap: 10,
          execute: () => Promise.resolve(ok('x'.repeat(50))),
        }),
        defineTool({
          name: 'slow',
          description: 'x',
          schema: z.object({}),
          timeoutMs: 1000,
          resultCap: 10,
          execute: () => new Promise(() => undefined),
        }),
      ],
      toolCalls: { record: () => 'id' },
    });
    const big = await registry.call('big', '{}', s.ctx(PUBLIC));
    expect(big.content).toBe('x'.repeat(10) + TRUNCATED_MARKER);
    const p = registry.call('slow', '{}', s.ctx(PUBLIC));
    await s.clock.advanceAsync(1000);
    expect((await p).code).toBe('timeout');
  });

  it('turns a tool that throws synchronously into a tool_failed result', async () => {
    const s = setup();
    const rows: unknown[] = [];
    const registry = createToolRegistry({
      tools: [
        defineTool({
          name: 'sync_throw',
          description: 'x',
          schema: z.object({}),
          timeoutMs: 1000,
          resultCap: 100,
          execute: () => {
            throw new Error('EISDIR: illegal operation on a directory');
          },
        }),
      ],
      toolCalls: { record: (r) => (rows.push(r), 'id') },
    });
    const out = await registry.call('sync_throw', '{}', s.ctx(PUBLIC));
    expect(out.ok).toBe(false);
    expect(out.code).toBe('tool_failed');
    expect(JSON.parse(out.content).error.code).toBe('tool_failed');
    expect(rows).toHaveLength(1);
  });
});
