import {
  ChannelType,
  Client,
  Events,
  ActivityType,
  GatewayIntentBits,
  Partials,
  type Guild,
  type Message,
  type Presence,
  type MessageReaction,
  type PartialMessage,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from 'discord.js';
import { toError, type Logger } from '@yuki/kernel';
import type { DiscordGateway, IncomingMessage, IncomingReaction, SendTarget } from './gateway.js';
import { createDiscordJsVoice } from './voice/discordjs-voice.js';

/** Hosts attachments may be downloaded from. */
const ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

/** Display name of a user: server nickname, global name, or user name. */
function nameOf(user: User | PartialUser, nickname?: string | null): string {
  return nickname ?? user.globalName ?? user.username ?? user.id;
}

/** The presence activity kind of a discord.js activity type. */
function activityKind(
  type: ActivityType,
): 'playing' | 'streaming' | 'listening' | 'watching' | 'competing' | 'custom' {
  switch (type) {
    case ActivityType.Playing:
      return 'playing';
    case ActivityType.Streaming:
      return 'streaming';
    case ActivityType.Listening:
      return 'listening';
    case ActivityType.Watching:
      return 'watching';
    case ActivityType.Competing:
      return 'competing';
    default:
      return 'custom';
  }
}

/**
 * The production {@link DiscordGateway} on discord.js: intents for
 * DMs, guild messages, message content and reactions. Outgoing messages never
 * ping anyone (`allowedMentions: { parse: [] }`).
 */
export function createDiscordJsGateway(deps: {
  token: string;
  logger: Logger;
  /** Read members' presence (needs the privileged presence and members intents). */
  presence?: boolean;
  /** Join voice channels (needs the voice states intent). */
  voice?: boolean;
}): DiscordGateway {
  const client = new Client({
    intents: [
      ...(deps.presence === true
        ? [GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildMembers]
        : []),
      // Voice: who is in which voice channel (joining and summoning need it).
      ...(deps.voice === true ? [GatewayIntentBits.GuildVoiceStates] : []),
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.DirectMessageReactions,
      // Typing signals keep a message aggregation open.
      GatewayIntentBits.GuildMessageTyping,
      GatewayIntentBits.DirectMessageTyping,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });
  client.on(Events.Error, (e) => {
    deps.logger.error({ err: e }, 'Discord client error');
  });
  client.on(Events.ShardDisconnect, () => {
    deps.logger.warn('Discord gateway disconnected; discord.js reconnects');
  });

  const botId = (): string => client.user?.id ?? '';

  const toIncoming = (m: Message): IncomingMessage => ({
    id: m.id,
    channelId: m.channelId,
    isDm: m.channel.type === ChannelType.DM,
    author: {
      id: m.author.id,
      displayName: nameOf(m.author, m.member?.nickname),
      bot: m.author.bot,
    },
    content: m.content,
    mentionsBot: m.mentions.users.has(botId()),
    replyToMessageId: m.reference?.messageId ?? null,
    replyToBot: m.mentions.repliedUser?.id === botId(),
    attachments: [...m.attachments.values()].map((a) => ({
      name: a.name,
      contentType: a.contentType,
      size: a.size,
      url: a.url,
    })),
  });

  const resolveTarget = async (target: SendTarget) => {
    if (target.kind === 'dm') {
      const user = await client.users.fetch(target.userId);
      return user.dmChannel ?? (await user.createDM());
    }
    const ch = await client.channels.fetch(target.channelId);
    if (!ch?.isSendable()) throw new Error(`cannot send to channel ${target.channelId}`);
    return ch;
  };

  const reactionHandler =
    (handler: (r: IncomingReaction) => void, removed: boolean) =>
    async (
      reaction: MessageReaction | PartialMessageReaction,
      user: User | PartialUser,
    ): Promise<void> => {
      try {
        const full = reaction.partial ? await reaction.fetch() : reaction;
        const message: Message | PartialMessage = full.message.partial
          ? await full.message.fetch()
          : full.message;
        const u = user.partial ? await user.fetch() : user;
        handler({
          messageId: message.id,
          channelId: message.channelId,
          isDm: message.channel.type === ChannelType.DM,
          user: { id: u.id, displayName: nameOf(u), bot: u.bot },
          emoji: full.emoji.name ?? '',
          removed,
          onBotMessage: message.author.id === botId(),
        });
      } catch (e) {
        deps.logger.warn({ err: toError(e) }, 'could not read a reaction');
      }
    };

  const voice =
    deps.voice === true ? createDiscordJsVoice({ client, logger: deps.logger }) : undefined;

  return {
    ...(voice ? { voice: () => voice } : {}),
    async login() {
      const ready = new Promise<string>((resolve) => {
        client.once(Events.ClientReady, (c) => {
          resolve(c.user.id);
        });
      });
      await client.login(deps.token);
      return ready;
    },
    async destroy() {
      await client.destroy();
    },
    onMessage(handler) {
      client.on(Events.MessageCreate, (m) => {
        handler(toIncoming(m));
      });
    },
    onReaction(handler) {
      const add = reactionHandler(handler, false);
      const remove = reactionHandler(handler, true);
      client.on(Events.MessageReactionAdd, (r, u) => void add(r, u));
      client.on(Events.MessageReactionRemove, (r, u) => void remove(r, u));
    },
    onPresence(handler) {
      if (deps.presence !== true) return;
      const emit = (p: Presence): void => {
        const user = p.user;
        if (!user) return;
        handler({
          userId: user.id,
          bot: user.bot,
          // Only the kind, name and text: start times and durations are dropped here.
          activities: p.activities.map((a) => ({
            type: activityKind(a.type),
            name: a.name,
            ...(a.details ? { details: a.details } : {}),
            ...(a.state ? { state: a.state } : {}),
          })),
        });
      };
      // Discord only sends a presence update on a change; what members were already doing
      // arrives with the guild at login, so it is read once here (else she is blind after
      // every restart until someone's activity changes).
      const seed = (guild: Guild): number => {
        let n = 0;
        for (const p of guild.presences.cache.values()) {
          if (p.activities.length > 0) n++;
          emit(p);
        }
        return n;
      };
      client.on(Events.PresenceUpdate, (_old, p) => {
        emit(p);
      });
      client.on(Events.GuildCreate, (g) => {
        seed(g);
      });
      const seedAll = (): void => {
        let guilds = 0;
        let withActivity = 0;
        for (const g of client.guilds.cache.values()) {
          guilds++;
          withActivity += seed(g);
        }
        // Only counts, never who or what: shows whether presence data reaches her at all.
        deps.logger.info({ guilds, members_with_activity: withActivity }, 'presence read at login');
      };
      if (client.isReady()) seedAll();
      else client.once(Events.ClientReady, seedAll);
    },
    onTyping(handler) {
      client.on(Events.TypingStart, (t) => {
        handler({
          channelId: t.channel.id,
          isDm: t.channel.type === ChannelType.DM,
          user: { id: t.user.id, bot: t.user.bot },
        });
      });
    },
    async send(target, content, replyTo, files) {
      const ch = await resolveTarget(target);
      const sent = await ch.send({
        content,
        ...(files !== undefined && files.length > 0
          ? { files: files.map((f) => ({ attachment: f.bytes, name: f.name })) }
          : {}),
        allowedMentions: { parse: [], repliedUser: false },
        ...(replyTo !== undefined
          ? { reply: { messageReference: replyTo, failIfNotExists: false } }
          : {}),
      });
      return sent.id;
    },
    async typing(target) {
      const ch = await resolveTarget(target);
      await ch.sendTyping();
    },
    async download(url, maxBytes) {
      const u = new URL(url);
      if (u.protocol !== 'https:' || !ATTACHMENT_HOSTS.has(u.hostname)) {
        throw new Error(`refusing to download from ${u.hostname}`);
      }
      const res = await fetch(u);
      if (!res.ok || !res.body) throw new Error(`HTTP ${String(res.status)}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const part of res.body) {
        const chunk = part as Uint8Array;
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error('attachment larger than allowed');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
  };
}
