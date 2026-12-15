/**
 * @packageDocumentation
 * Activity log (activity log) formatting and delivery.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/activity-log' as const;

/** Marker type for the `@yuki/activity-log` package. */
export type ActivityLogPackage = typeof PACKAGE_NAME;

export * from './entries.js';
export * from './publisher.js';
export * from './summaries.js';
