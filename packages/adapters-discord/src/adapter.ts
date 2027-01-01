import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  err,
  ok,
  toError,
  type ChannelId,
  type PersonId,
  type Clock,
  type Config,
  type IdGenerator,
  type Logger,
  type TimerHandle,
  dmAllowed,
} from '@yuki/kernel';
import type { Attachment, EventFactory, EventPublisher, Visibility } from '@yuki/events';
import { PUBLIC, privateTo, type AttachmentRepository, type PersonRepository } from '@yuki/memory';
import { splitMessage, type OutputGuard, type TextSink } from '@yuki/outputs';
import { discordPerson, dmChannel, guildChannel, targetOf } from './channels.js';
import type { PresenceActivity, PresenceStore } from './presence.js';
import {
  RateLimitedError,
  type DiscordGateway,
  type IncomingMessage,
  type IncomingReaction,
  type OutgoingFile,
  type SendTarget,
} from './gateway.js';

/** The front adapter contract. */
export interface FrontAdapter {
  readonly source: 'discord_dm';
  start(bus: EventPublisher): Promise<void>;
  stop(): Promise<void>;
  sink(): TextSink;
}

/** Adapter notices for the activity log. */
export type DiscordNotice =
  | { type: 'dm_not_allowed'; person: string }
  | { type: 'presence_setting'; person: string; value: 'on' | 'off' }
  | { type: 'send_failed'; channel: ChannelId; error: string };

/** Dependencies of {@link createDiscordAdapter}. */
export type DiscordAdapterDeps = {
  config: Pick<Config, 'timezone' | 'owner' | 'perception'> & {
    discord: Pick<Config['discord'], 'dm' | 'channels'>;
    paths: Pick<Config['paths'], 'data_dir'>;
  };
  gateway: DiscordGateway;
  persons: Pick<PersonRepository, 'ensure' | 'get' | 'resolve' | 'updateSettings'>;
  /** Presence awareness: members' presence in memory (absent: off). */
  presence?: PresenceStore;
  /** Each presence update of someone who did not opt out (the daemon remembers it for people she knows). */
  onPresence?: (personId: PersonId, name: string, activities: readonly PresenceActivity[]) => void;
  /** Someone typed `!presence off`: what was remembered about them goes too. */
  onPresenceOff?: (personId: PersonId) => void;
  attachments: Pick<AttachmentRepository, 'recordForEvent'>;
  events: EventFactory;
  clock: Clock;
  ids: IdGenerator;
  logger: Logger;
  /**
   * The output guard. Required when any configured channel is public: a public
   * channel cannot be enabled without it.
   */
  guard: OutputGuard | undefined;
  notify: (n: DiscordNotice) => void;
  /**
   * Read a picture of her workspace media folder to send with a message (the daemon checks
   * the path stays inside the folder). Absent: pictures are not sent, only the text.
   */
  readPicture?: (
    path: string,
  ) =>
    | { ok: true; value: { bytes: Buffer; name: string } }
    | { ok: false; error: { message: string } };
  /** The persona's name: a mention of the bot reads as `@<name>` in the text (default Yuki). */
  personaName?: string;
  /**
   * Someone who may not DM her: whether the redirect line is due today (and
   * mark it sent). Absent: no line is sent.
   */
  redirectDue?: (platformUserId: string) => boolean;
  /** Picks a redirect line (default: the first). */
  random?: () => number;
  /** Someone allowed is typing in a lane Yuki listens to (orchestrator `typing`). */
  onTyping?: (lane: ChannelId, person: PersonId) => void;
  /**
   * `!voice …` (join, leave, status): handled before anything reaches the bus or
   * a model. Returns the reply line, `null` for no reply, `undefined` when it is
   * no voice command (see `DiscordVoice.command`). Absent: voice is off.
   */
  voiceCommand?: (userId: string, text: string) => Promise<string | null | undefined>;
};

/** Thrown by `start` when the configuration is unsafe. */
export class AdapterConfigError extends Error {}

const TYPING_REFRESH_MS = 8000;

/**
 * A send failure worth retrying later: network errors, timeouts, rate limits
 * and 5xx. A 4xx from Discord (missing access, unknown channel) is permanent.
 */
export function isTransient(e: unknown): boolean {
  if (e instanceof RateLimitedError) return true;
  const status =
    typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number'
      ? e.status
      : undefined;
  return status === undefined || status >= 500 || status === 429;
}
const MAX_SEND_ATTEMPTS = 4;

/** Create the Discord text adapter. */
export function createDiscordAdapter(deps: DiscordAdapterDeps): FrontAdapter {
  const { config, gateway, logger, clock } = deps;
  /** When each user last got a `!presence` confirmation (epoch ms; memory only). */
  const presenceReplies = new Map<string, number>();
  const owner = config.owner.person_id;
  const allowed = (personId: string): boolean => dmAllowed(config.discord.dm, owner, personId);
  const channels = new Map(config.discord.channels.map((c) => [c.id, c]));
  const attachmentDir = join(config.paths.data_dir, 'attachments');
  /** Per-target send queues keep chunks and replies in order. */
  const queues = new Map<string, Promise<unknown>>();
  let bus: EventPublisher | undefined;
  let botId = '';
  /** Platform ids of recent incoming messages, to thread replies in public channels. */
  const platformIdOfEvent = new Map<string, string>();
  const rememberPlatformId = (eventId: string, platformId: string): void => {
    platformIdOfEvent.set(eventId, platformId);
    if (platformIdOfEvent.size > 1000) {
      const oldest = platformIdOfEvent.keys().next().value;
      if (oldest !== undefined) platformIdOfEvent.delete(oldest);
    }
  };

  const channelVisibility = (channelId: string): Visibility | undefined => {
    const c = channels.get(channelId);
    if (!c) return undefined;
    return c.visibility === 'public' ? PUBLIC : privateTo(...(c.audience ?? []));
  };

  const cleanText = (text: string): string =>
    text.replace(new RegExp(`<@!?${botId}>`, 'g'), `@${deps.personaName ?? 'Yuki'}`).trim();

  /** Download allowed images; everything else becomes a note. */
  const capture = async (
    m: IncomingMessage,
  ): Promise<{ attachments: Attachment[]; notes: string[] }> => {
    const p = config.perception;
    const attachments: Attachment[] = [];
    const notes: string[] = [];
    for (const a of m.attachments) {
      const mime = (a.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (!p.allowed_mime.includes(mime)) {
        notes.push(`[file: ${a.name}, not read]`);
        continue;
      }
      if (a.size > p.max_image_bytes) {
        notes.push(`[image too large: ${a.name}]`);
        continue;
      }
      if (attachments.length >= p.max_images_per_turn) {
        notes.push(`[image not read, too many images: ${a.name}]`);
        continue;
      }
      try {
        const bytes = await gateway.download(a.url, p.max_image_bytes);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        mkdirSync(attachmentDir, { recursive: true });
        const storagePath = join(attachmentDir, sha256);
        if (!existsSync(storagePath)) writeFileSync(storagePath, bytes, { mode: 0o600 });
        attachments.push({
          id: deps.ids(),
          kind: 'image',
          mime,
          bytes: bytes.length,
          sha256,
          storagePath,
        });
      } catch (e) {
        logger.warn({ err: toError(e), name: a.name }, 'attachment download failed');
        notes.push(`[image could not be downloaded: ${a.name}]`);
      }
    }
    return { attachments, notes };
  };

  const onMessage = async (m: IncomingMessage): Promise<void> => {
    if (!bus || m.author.bot || m.author.id === botId) return;
    let source: 'discord_dm' | 'discord_channel';
    let channel: ChannelId;
    let visibility: Visibility;
    let addressed: boolean;
    // `!voice …` from the owner or a summoner, in a DM or a configured channel: never stored.
    if (
      deps.voiceCommand &&
      /^!voice\b/i.test(m.content.trim()) &&
      (m.isDm || channels.has(m.channelId))
    ) {
      const reply = await deps.voiceCommand(m.author.id, m.content);
      if (reply !== undefined) {
        if (reply !== null) {
          const target: SendTarget = m.isDm
            ? { kind: 'dm', userId: m.author.id }
            : { kind: 'channel', channelId: m.channelId };
          try {
            await gateway.send(target, reply);
          } catch (e) {
            logger.warn({ err: toError(e) }, 'voice command reply not sent');
          }
        }
        return;
      }
    }
    // `!presence off|on` works for anyone, in a channel or any DM, before the DM policy;
    // it never reaches the bus or a model and gets a fixed confirmation.
    const presenceCmd = /^!presence\s+(on|off)\s*$/i.exec(m.content.trim());
    if (presenceCmd && (m.isDm || channels.has(m.channelId))) {
      const value = (presenceCmd[1] ?? 'on').toLowerCase() === 'off' ? 'off' : 'on';
      const known = deps.persons.get(discordPerson(m.author.id));
      // A repeat of the current setting changes nothing and gets no reply, and confirmations
      // to one person are at least a minute apart, so the command cannot be used to spam.
      const current = known?.settings.presence ?? 'on';
      const lastMs = presenceReplies.get(m.author.id);
      const quiet =
        (known !== undefined && current === value) ||
        (lastMs !== undefined && clock.nowMs() - lastMs < 60_000);
      if (quiet) {
        // An opt-out always takes effect, even when no confirmation is sent.
        if (value === 'off') {
          const who = deps.persons.ensure(discordPerson(m.author.id), m.author.displayName);
          deps.persons.updateSettings(who.id, { presence: 'off' });
          deps.presence?.clear(who.id);
          deps.onPresenceOff?.(who.id);
        }
        return;
      }
      presenceReplies.set(m.author.id, clock.nowMs());
      if (presenceReplies.size > 5000) presenceReplies.clear();
      const who = deps.persons.ensure(discordPerson(m.author.id), m.author.displayName);
      deps.persons.updateSettings(who.id, { presence: value });
      if (value === 'off') {
        deps.presence?.clear(who.id);
        deps.onPresenceOff?.(who.id);
      }
      deps.notify({ type: 'presence_setting', person: who.id, value });
      const target: SendTarget = m.isDm
        ? { kind: 'dm', userId: m.author.id }
        : { kind: 'channel', channelId: m.channelId };
      try {
        await gateway.send(
          target,
          value === 'off'
            ? 'Okay, I will not look at what you are playing or listening to.'
            : 'Okay, I may notice what you are playing or listening to again.',
        );
      } catch (e) {
        logger.warn({ err: toError(e) }, 'presence confirmation not sent');
      }
      return;
    }
    // A DM from someone who may not write to her never reaches the bus, memory or a model:
    // no person, no stored text; at most one redirect line a day.
    if (m.isDm && !allowed(discordPerson(m.author.id))) {
      deps.notify({ type: 'dm_not_allowed', person: discordPerson(m.author.id) });
      if (deps.redirectDue?.(m.author.id) === true) {
        const lines = config.discord.dm.redirect_lines;
        const line =
          lines[Math.floor((deps.random ?? (() => 0))() * lines.length)] ?? lines[0] ?? '';
        const channelId = config.discord.dm.redirect_channel_id;
        const text = line.replace(
          /\{channel\}/g,
          channelId !== undefined ? `<#${channelId}>` : 'the server',
        );
        try {
          await gateway.send({ kind: 'dm', userId: m.author.id }, text);
        } catch (e) {
          logger.warn({ err: toError(e) }, 'redirect line not sent');
        }
      }
      return;
    }
    const person = deps.persons.ensure(discordPerson(m.author.id), m.author.displayName);
    if (m.isDm) {
      source = 'discord_dm';
      channel = dmChannel(m.author.id);
      visibility = privateTo(person.id);
      addressed = true;
    } else {
      const v = channelVisibility(m.channelId);
      const cfg = channels.get(m.channelId);
      if (!v || !cfg) return; // not a configured channel
      source = 'discord_channel';
      channel = guildChannel(m.channelId);
      visibility = v;
      // In a group channel the room decides whether she joins: only a real mention or reply addresses her.
      addressed =
        m.mentionsBot ||
        m.replyToBot ||
        (cfg.conversation.mode !== 'group' && !cfg.require_mention);
    }
    // Files from people who may not talk to Yuki are never downloaded.
    const { attachments, notes } = await capture(m);
    const text = cleanText(m.content);
    if (text === '' && attachments.length === 0 && notes.length === 0) return;
    const published = bus.publish(
      deps.events.make({
        kind: 'message',
        source,
        channel,
        person: { id: person.id, name: person.displayName },
        ...(text !== '' ? { text } : {}),
        addressed,
        visibility,
        attachments,
        meta: {
          platformMessageId: m.id,
          ...(m.replyToMessageId !== null ? { replyToPlatformMessageId: m.replyToMessageId } : {}),
          ...(notes.length > 0 ? { attachmentNotes: notes } : {}),
        },
      }),
    );
    if (!published.ok) {
      logger.error(
        { code: published.error.code, error: published.error.message },
        'could not publish a Discord message',
      );
      return;
    }
    rememberPlatformId(published.value.id, m.id);
    if (attachments.length > 0) {
      deps.attachments.recordForEvent(published.value, {
        retentionDays: config.perception.retention_days,
      });
    }
  };

  const onReaction = (r: IncomingReaction): void => {
    if (!bus || r.user.bot || !r.onBotMessage) return;
    let channel: ChannelId;
    let visibility: Visibility;
    const person = deps.persons.ensure(discordPerson(r.user.id), r.user.displayName);
    if (r.isDm) {
      channel = dmChannel(r.user.id);
      visibility = privateTo(person.id);
    } else {
      const v = channelVisibility(r.channelId);
      if (!v) return;
      channel = guildChannel(r.channelId);
      visibility = v;
    }
    const res = bus.publish(
      deps.events.make({
        kind: 'reaction',
        source: r.isDm ? 'discord_dm' : 'discord_channel',
        channel,
        person: { id: person.id, name: person.displayName },
        addressed: false,
        visibility,
        meta: { emoji: r.emoji, targetPlatformMessageId: r.messageId, removed: r.removed },
      }),
    );
    if (!res.ok) logger.error({ code: res.error.code }, 'could not publish a reaction');
  };

  /** Send with retries on rate limits, using the injected clock. */
  const sendOne = async (
    target: SendTarget,
    content: string,
    replyTo?: string,
    files?: readonly OutgoingFile[],
  ): Promise<string> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await gateway.send(target, content, replyTo, files);
      } catch (e) {
        if (e instanceof RateLimitedError && attempt < MAX_SEND_ATTEMPTS) {
          logger.warn({ retry_after_ms: e.retryAfterMs }, 'Discord rate limit; waiting');
          await clock.sleep(e.retryAfterMs);
          continue;
        }
        throw e;
      }
    }
  };

  const sink: TextSink = {
    kind: 'text',
    typing(channel) {
      const target = targetOf(channel);
      if (!target) return () => undefined;
      let stopped = false;
      let timer: TimerHandle | undefined;
      const tick = (): void => {
        if (stopped) return;
        gateway.typing(target).catch((e: unknown) => {
          logger.debug({ err: toError(e) }, 'typing indicator failed');
        });
        timer = clock.setTimeout(tick, TYPING_REFRESH_MS);
      };
      tick();
      return () => {
        stopped = true;
        if (timer !== undefined) clock.clearTimeout(timer);
      };
    },
    deliver(out) {
      const target = targetOf(out.channel);
      if (!target)
        return Promise.resolve(
          err({
            code: 'unknown_channel' as const,
            message: `not a Discord channel: ${out.channel}`,
          }),
        );
      // Public output without a guard never leaves (defense in depth; the guarded sink checks first).
      if (out.audience.kind === 'public' && !deps.guard) {
        return Promise.resolve(
          err({ code: 'no_guard' as const, message: 'public output needs the output guard' }),
        );
      }
      const key = out.channel;
      const replyTo =
        target.kind === 'channel' && out.replyToEventId !== undefined
          ? platformIdOfEvent.get(out.replyToEventId)
          : undefined;
      const chunks = splitMessage(out.text);
      // Her pictures go with the last piece of text; one that cannot be read stays behind.
      const files: OutgoingFile[] = [];
      const attached: string[] = [];
      for (const path of out.attachments ?? []) {
        const f = deps.readPicture?.(path);
        if (f?.ok === true) {
          files.push({ name: f.value.name, bytes: f.value.bytes });
          attached.push(path);
        } else if (f !== undefined) {
          logger.warn({ path, error: f.error.message }, 'picture not sent');
        }
      }
      const ids: string[] = [];
      const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
        for (const [i, chunk] of chunks.entries()) {
          const last = i === chunks.length - 1;
          ids.push(
            await sendOne(
              target,
              chunk,
              i === 0 ? replyTo : undefined,
              last && files.length > 0 ? files : undefined,
            ),
          );
        }
        return ids;
      });
      queues.set(
        key,
        run.catch(() => undefined),
      );
      return run.then(
        (sent) => ok({ platformMessageIds: sent, ...(attached.length > 0 ? { attached } : {}) }),
        (e: unknown) => {
          const message = toError(e).message;
          deps.notify({ type: 'send_failed', channel: out.channel, error: message });
          return err({
            code: 'send_failed' as const,
            message,
            retryable: isTransient(e),
            ...(ids.length > 0
              ? {
                  partial: {
                    platformMessageIds: [...ids],
                    remainingText: chunks.slice(ids.length).join('\n'),
                  },
                }
              : {}),
          });
        },
      );
    },
  };

  return {
    source: 'discord_dm',
    async start(publisher) {
      const publicChannels = config.discord.channels.filter((c) => c.visibility === 'public');
      if (publicChannels.length > 0 && !deps.guard) {
        throw new AdapterConfigError(
          `public channel(s) ${publicChannels.map((c) => c.id).join(', ')} need the output guard; refusing to start`,
        );
      }
      bus = publisher;
      gateway.onMessage((m) => {
        onMessage(m).catch((e: unknown) => {
          logger.error({ err: toError(e) }, 'handling a Discord message failed');
        });
      });
      // Presence: in memory only, never for someone who opted out.
      gateway.onPresence?.((p) => {
        if (!deps.presence || p.bot) return;
        const id = deps.persons.resolve(discordPerson(p.userId)) ?? discordPerson(p.userId);
        if (deps.persons.get(id)?.settings.presence === 'off') return;
        deps.presence.set(id, p.activities);
        deps.onPresence?.(id, deps.persons.get(id)?.displayName ?? 'someone', p.activities);
      });
      gateway.onTyping((t) => {
        if (!bus || t.user.bot || t.user.id === botId || !deps.onTyping) return;
        const person = discordPerson(t.user.id);
        if (t.isDm) {
          if (allowed(person)) deps.onTyping(dmChannel(t.user.id), person);
        } else if (channels.has(t.channelId)) {
          deps.onTyping(guildChannel(t.channelId), person);
        }
      });
      gateway.onReaction((r) => {
        try {
          onReaction(r);
        } catch (e) {
          logger.error({ err: toError(e) }, 'handling a Discord reaction failed');
        }
      });
      botId = await gateway.login();
      logger.info(
        { bot_id: botId, channels: config.discord.channels.length },
        'Discord adapter started',
      );
    },
    async stop() {
      bus = undefined;
      await gateway.destroy();
    },
    sink: () => sink,
  };
}
