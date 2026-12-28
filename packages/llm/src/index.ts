/**
 * @packageDocumentation
 * LLM layer: the guarded {@link LlmProvider}, the OpenRouter
 * backend, {@link FakeLlm}, cost accounting and the daily budget guard.
 *
 * Wiring rule: only the composition root creates a {@link ModelBackend}, and
 * it hands it to {@link createLlmClient} immediately. Everything else,
 * tools included, receives the guarded `LlmProvider`.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/llm' as const;

export * from './types.js';
export * from './cost.js';
export * from './budget.js';
export * from './client.js';
export * from './structured.js';
export * from './openrouter.js';
export * from './image-mime.js';
export * from './fake.js';
export * from './embeddings.js';
export * from './audio.js';
