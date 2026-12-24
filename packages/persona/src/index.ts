/**
 * @packageDocumentation
 * Persona: loading the owner-authored character and rules files, and
 * parsing model output (mood tags).
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/persona' as const;

export * from './load.js';
export * from './mood.js';
export * from './style-examples.js';
export * from './proposals.js';
export * from './expressions.js';
export * from './formats.js';
export * from './blocklist.js';
export * from './modes.js';
export * from './stage.js';
export * from './voice.js';
