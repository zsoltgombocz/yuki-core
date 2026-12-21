/**
 * @packageDocumentation
 * Kernel: clock, results, ids, errors, time zones, secret redaction, logging and configuration.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/kernel' as const;

export * from './result.js';
export * from './errors.js';
export * from './clock.js';
export * from './fake-clock.js';
export * from './ids.js';
export * from './time.js';
export * from './secrets.js';
export * from './logger.js';
export * from './config/schema.js';
export * from './config/load.js';
export * from './config/web-edit.js';
