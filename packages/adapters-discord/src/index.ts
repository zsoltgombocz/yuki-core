/**
 * @packageDocumentation
 * Discord text adapter and text sink, and the voice front (ears and mouth in voice channels).
 */

/** Name of this package. */
export const PACKAGE_NAME = '@yuki/adapters-discord' as const;

export * from './gateway.js';
export * from './channels.js';
export * from './adapter.js';
export { createDiscordJsGateway } from './discordjs-gateway.js';
export * from './presence.js';
export * from './voice/voice-gateway.js';
export * from './voice/discord-voice.js';
export {
  createPcmUpsampler,
  createOpusScriptDecoder,
  DISCORD_PCM_BYTES_PER_MS,
  type OpusDecoder,
  type OpusDecoderFactory,
} from './voice/audio.js';
