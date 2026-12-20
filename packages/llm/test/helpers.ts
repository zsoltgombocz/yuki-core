import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  unwrap,
  type Config,
} from '@yuki/kernel';
import { createLlmCallRepository, migrate, openDatabase } from '@yuki/memory';
import {
  createBudgetGuard,
  createFakeLlm,
  createLlmClient,
  type BudgetNotice,
  type ContextNotice,
  type ReasoningNotice,
  type FallbackNotice,
  type ModelBackend,
} from '../src/index.js';

export const LLM_CONFIG = {
  provider: 'fake',
  api_key_env: 'X',
  base_url: 'https://openrouter.ai/api/v1',
  request_timeout_ms: 60_000,
  roles: {
    chat: {
      model: 'anthropic/sonnet',
      fallback: ['anthropic/haiku'],
      temperature: 0.95,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    background: {
      model: 'anthropic/haiku',
      fallback: ['deepseek/flash'],
      temperature: 0.7,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    utility: {
      model: 'deepseek/flash',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    vision: {
      model: 'anthropic/haiku',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
  },
  capabilities: { 'anthropic/sonnet': { images: true }, 'anthropic/haiku': { images: false } },
  reasoning: { chat: 'none', background: 'low', utility: 'none', vision: 'none' },
  prices: {
    'anthropic/sonnet': { input_per_mtok: 3, output_per_mtok: 15 },
    'anthropic/haiku': { input_per_mtok: 1, output_per_mtok: 5, cached_input_per_mtok: 0.1 },
  },
  budget: { daily_usd: 1, soft_ratio: 0.8, on_exceeded: 'downgrade', inner_life_share: 0.3 },
} satisfies Config['llm'];

export function setupLlm(
  opts: {
    onExceeded?: Config['llm']['budget']['on_exceeded'];
    backend?: ModelBackend;
    random?: () => number;
    capabilities?: Config['llm']['capabilities'];
    roles?: Partial<Config['llm']['roles']>;
  } = {},
) {
  const clock = createFakeClock('2026-12-11T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const calls = createLlmCallRepository(db, { clock, ids });
  const fake = createFakeLlm();
  const notices: (BudgetNotice | FallbackNotice | ContextNotice | ReasoningNotice)[] = [];
  const config = {
    ...LLM_CONFIG,
    budget: { ...LLM_CONFIG.budget, on_exceeded: opts.onExceeded ?? 'downgrade' },
    capabilities: opts.capabilities ?? LLM_CONFIG.capabilities,
    roles: { ...LLM_CONFIG.roles, ...opts.roles },
  };
  const budget = createBudgetGuard({
    config: { timezone: 'Europe/Budapest', llm: config },
    calls,
    clock,
    notify: (n) => notices.push(n),
  });
  const llm = createLlmClient({
    backend: opts.backend ?? fake,
    config,
    budget,
    calls,
    clock,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
    random: opts.random ?? (() => 0.5),
  });
  const rows = () =>
    db
      .prepare<
        [],
        { model: string; attempt: number; outcome: string; cost_usd: number; role: string }
      >('SELECT model, attempt, outcome, cost_usd, role FROM llm_calls ORDER BY ts_ms, rowid')
      .all();
  /** Pretend `usd` was spent today (by the inner life when `innerLife`). */
  const spend = (usd: number, innerLife = false) =>
    calls.record({
      ...(innerLife ? { innerLife: true } : {}),
      role: 'chat',
      model: 'anthropic/sonnet',
      purpose: 'seed',
      attempt: 1,
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      costUsd: usd,
      latencyMs: 0,
      outcome: 'ok',
    });
  return { clock, db, calls, fake, notices, budget, llm, rows, spend };
}

export const ask = { messages: [{ role: 'user' as const, content: 'hi' }] };
