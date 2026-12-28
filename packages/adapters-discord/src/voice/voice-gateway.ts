/** Someone in a voice channel, as the voice front needs them. */
export type VoiceMember = { id: string; displayName: string; bot: boolean };

/** A guild voice channel she could join. */
export type VoiceChannelInfo = { channelId: string; guildId: string; name: string };

/**
 * One live voice connection. The production implementation wraps
 * `@discordjs/voice` (end-to-end encrypted with DAVE); tests use a fake.
 */
export interface VoiceConnectionPort {
  readonly channelId: string;
  /** Someone started speaking (Discord's speaking signal; their audio follows). */
  onSpeakingStart(handler: (userId: string) => void): void;
  /**
   * The Opus packets of one user, decrypted, as they arrive (one per 20 ms of
   * speech). Returns the unsubscribe function.
   */
  subscribe(userId: string, handler: (packet: Uint8Array) => void): () => void;
  /**
   * Play audio until it ends or the signal aborts; resolves when playback
   * stopped. `raw`: PCM at 48 kHz, stereo, 16-bit little-endian; `arbitrary`:
   * any container FFmpeg reads (MP3, Ogg Opus), which needs FFmpeg installed.
   */
  play(
    audio: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    input: 'raw' | 'arbitrary',
  ): Promise<void>;
  /** Who is in the channel now. */
  members(): VoiceMember[];
  /** The connection was lost for good (kicked, channel deleted, gave up reconnecting). */
  onClosed(handler: (reason: string) => void): void;
  /** Leave the channel. */
  destroy(): void;
}

/** The slice of Discord voice the voice front uses. */
export interface DiscordVoiceGateway {
  /** The bot's own user id ('' before login). */
  botId(): string;
  /** A voice channel by id, if it is one the bot can see. */
  channel(channelId: string): Promise<VoiceChannelInfo | undefined>;
  /** The voice channel a user is in now, if any (in a guild the bot shares). */
  userChannel(userId: string): string | undefined;
  /** Join a voice channel (not deafened: she has to hear); resolves once connected. */
  join(info: VoiceChannelInfo): Promise<VoiceConnectionPort>;
}
