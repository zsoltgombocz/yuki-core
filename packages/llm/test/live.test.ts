import { createIdGenerator, createNullLogger, createSystemClock, unwrap } from '@yuki/kernel';
import { createLlmCallRepository, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createBudgetGuard, createLlmClient, createOpenRouterBackend } from '../src/index.js';
import { LLM_CONFIG } from './helpers.js';

/**
 * Live smoke test: one real chat call through OpenRouter.
 * Skipped unless LIVE=1. Run: LIVE=1 OPENROUTER_API_KEY=… LIVE_MODEL=… pnpm vitest run packages/llm/test/live.test.ts
 */
describe.skipIf(process.env.LIVE !== '1')('live OpenRouter smoke test', () => {
  it('completes one chat call and records it', async () => {
    const apiKey = process.env.OPENROUTER_API_KEY ?? '';
    const model = process.env.LIVE_MODEL ?? 'anthropic/claude-haiku-4.5';
    const clock = createSystemClock();
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const calls = createLlmCallRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const config = {
      ...LLM_CONFIG,
      roles: { ...LLM_CONFIG.roles, chat: { ...LLM_CONFIG.roles.chat, model, fallback: [] } },
    };
    const llm = createLlmClient({
      backend: createOpenRouterBackend({ apiKey, baseUrl: LLM_CONFIG.base_url, clock }),
      config,
      budget: createBudgetGuard({
        config: { timezone: 'Europe/Budapest', llm: config },
        calls,
        clock,
        notify: () => undefined,
      }),
      calls,
      clock,
      logger: createNullLogger(),
      notify: () => undefined,
    });
    const r = await llm.complete(
      { messages: [{ role: 'user', content: 'Reply with the single word: pong' }], maxTokens: 20 },
      { role: 'chat', purpose: 'smoke', origin: 'chat' },
    );
    expect(r.ok ? r.value.content.toLowerCase() : r.error.message).toContain('pong');
    expect(db.prepare('SELECT count(*) AS n FROM llm_calls').get()).toEqual({ n: 1 });
  }, 60_000);
});
