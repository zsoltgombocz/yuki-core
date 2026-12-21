/**
 * @packageDocumentation
 * Discord text adapter and text sink.
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/adapters-discord' as const;

export * from './gateway.js';
export * from './channels.js';
export * from './adapter.js';
export { createDiscordJsGateway } from './discordjs-gateway.js';
export * from './presence.js';
