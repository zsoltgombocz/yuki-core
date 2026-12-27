/**
 * @packageDocumentation
 * Attention: intake, aggregation, priority queue, lanes, modes, proactive rules.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/orchestrator' as const;

export * from './turn.js';
export * from './quiet-hours.js';
export * from './commands.js';
export * from './proactive.js';
export { createOrchestrator } from './orchestrator.js';
export type {
  RoomHistoryMessage,
  LaneActivitySource,
  LaneState,
  Orchestrator,
  OrchestratorDeps,
  OrchestratorNotice,
  OrchestratorStatus,
} from './orchestrator.js';
export * from './room.js';
export * from './senses.js';
export * from './source-policy.js';
export * from './reply-stream.js';
