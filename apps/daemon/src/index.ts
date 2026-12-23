/**
 * @packageDocumentation
 * Yuki-core daemon: composition root and process lifecycle.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/daemon' as const;

export * from './daemon.js';
export * from './runner.js';
export * from './feedback.js';
export * from './talk.js';
