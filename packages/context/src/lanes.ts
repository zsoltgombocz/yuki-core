import type { ChannelId } from '@yuki/kernel';

/** Lanes of the web platform's talk page: `web:talk:<person id>`. */
export const TALK_LANE_PREFIX = 'web:talk:';

/** The talk page lane of a person. */
export const talkLaneOf = (personId: string): ChannelId => `${TALK_LANE_PREFIX}${personId}`;

/** How a lane is named in the context: platform and channel name. */
export type LaneLabel = { platform: string; name: string };

/** Names lanes for Today, Recall and Now. */
export type LaneNamer = (channel: ChannelId) => LaneLabel;

/**
 * `discord:dm:<id>` → discord DM, `discord:ch:<id>` → discord #<id>,
 * `discord:voice:<guild>:<id>` → discord voice <id>; anything else as is.
 */
export const defaultLaneNamer: LaneNamer = (channel) => {
  if (channel.startsWith(TALK_LANE_PREFIX)) return { platform: 'web', name: 'talk page' };
  const m = /^([a-z]+):(dm|ch|voice):(.+)$/.exec(channel);
  if (!m?.[1] || !m[3]) return { platform: 'internal', name: channel };
  if (m[2] === 'voice') return { platform: m[1], name: `voice ${m[3].split(':').at(-1) ?? m[3]}` };
  return m[2] === 'dm' ? { platform: m[1], name: 'DM' } : { platform: m[1], name: `#${m[3]}` };
};

/**
 * The lane namer of a deployment: configured Discord channel names, and
 * `DM with <person>` for DMs; anything else falls back to {@link defaultLaneNamer}.
 */
export function createLaneNamer(deps: {
  /** Discord channel id (text or voice) → configured name. */
  channelNames: ReadonlyMap<string, string>;
  /** Display name of a person id (`discord:<id>`), if known. */
  personName: (personId: string) => string | undefined;
}): LaneNamer {
  return (lane) => {
    const m = /^discord:(dm|ch):(\d+)$/.exec(lane);
    const id = m?.[2];
    if (m?.[1] === 'dm' && id !== undefined)
      return {
        platform: 'discord',
        name: `DM with ${deps.personName(`discord:${id}`) ?? 'someone'}`,
      };
    if (m?.[1] === 'ch' && id !== undefined)
      return { platform: 'discord', name: `#${deps.channelNames.get(id) ?? id}` };
    const voice = /^discord:voice:\d+:(\d+)$/.exec(lane)?.[1];
    if (voice !== undefined)
      return { platform: 'discord', name: `voice ${deps.channelNames.get(voice) ?? voice}` };
    if (lane.startsWith(TALK_LANE_PREFIX))
      return {
        platform: 'web',
        name: `talk page with ${deps.personName(lane.slice(TALK_LANE_PREFIX.length)) ?? 'someone'}`,
      };
    return defaultLaneNamer(lane);
  };
}
