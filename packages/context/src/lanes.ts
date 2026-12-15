import type { ChannelId } from '@yuki/kernel';

/** How a lane is named in the context: platform and channel name. */
export type LaneLabel = { platform: string; name: string };

/** Names lanes for Today, Recall and Now. */
export type LaneNamer = (channel: ChannelId) => LaneLabel;

/** `discord:dm:<id>` → discord DM, `discord:ch:<id>` → discord #<id>; anything else as is. */
export const defaultLaneNamer: LaneNamer = (channel) => {
  const m = /^([a-z]+):(dm|ch):(.+)$/.exec(channel);
  if (!m?.[1] || !m[3]) return { platform: 'internal', name: channel };
  return m[2] === 'dm' ? { platform: m[1], name: 'DM' } : { platform: m[1], name: `#${m[3]}` };
};

/**
 * The lane namer of a deployment: configured Discord channel names, and
 * `DM with <person>` for DMs; anything else falls back to {@link defaultLaneNamer}.
 */
export function createLaneNamer(deps: {
  /** Discord channel id → configured name. */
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
    return defaultLaneNamer(lane);
  };
}
