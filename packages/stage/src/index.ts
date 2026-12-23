/**
 * @packageDocumentation
 * Stage signals for an avatar renderer, and the hub that derives them from what really
 * happens in a conversation (a turn, a run, a tool, a reply).
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/stage' as const;

export * from './signals.js';
export * from './hub.js';
