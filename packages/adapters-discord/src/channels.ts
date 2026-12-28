import type { ChannelId } from '@yuki/kernel';
import type { SendTarget } from './gateway.js';

/** Lane key of a DM with a Discord user. */
export const dmChannel = (userId: string): ChannelId => `discord:dm:${userId}`;
/** Lane key of a guild channel. */
export const guildChannel = (channelId: string): ChannelId => `discord:ch:${channelId}`;
/** Lane key of a guild voice channel: `discord:voice:<guild id>:<channel id>`. */
export const voiceChannel = (guildId: string, channelId: string): ChannelId =>
  `discord:voice:${guildId}:${channelId}`;
/** Person id of a Discord user. */
export const discordPerson = (userId: string): string => `discord:${userId}`;

/** Parse a lane key back into a send target. */
export function targetOf(channel: ChannelId): SendTarget | undefined {
  const dm = /^discord:dm:(\d+)$/.exec(channel);
  if (dm?.[1] !== undefined) return { kind: 'dm', userId: dm[1] };
  const ch = /^discord:ch:(\d+)$/.exec(channel);
  if (ch?.[1] !== undefined) return { kind: 'channel', channelId: ch[1] };
  return undefined;
}
