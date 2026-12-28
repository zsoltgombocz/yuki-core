import { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { ChannelType, type Client } from 'discord.js';
import { toError, type Logger } from '@yuki/kernel';
import type { DiscordVoiceGateway, VoiceConnectionPort } from './voice-gateway.js';

/** How long a dropped connection may take to come back before she gives up on it. */
const RECONNECT_MS = 5000;
/** How long joining may take. */
const JOIN_MS = 20_000;

/**
 * The production {@link DiscordVoiceGateway} on `@discordjs/voice` (DAVE
 * end-to-end encryption through `@snazzah/davey`, Opus through opusscript).
 * The discord.js client needs the `GuildVoiceStates` intent. Receiving audio
 * is not documented by Discord: it works per user today but may change.
 */
export function createDiscordJsVoice(deps: {
  client: Client;
  logger: Logger;
}): DiscordVoiceGateway {
  const { client, logger } = deps;
  return {
    botId: () => client.user?.id ?? '',
    async channel(channelId) {
      const ch = await client.channels.fetch(channelId).catch(() => null);
      if (!ch || (ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildStageVoice))
        return undefined;
      return { channelId: ch.id, guildId: ch.guildId, name: ch.name };
    },
    userChannel(userId) {
      for (const g of client.guilds.cache.values()) {
        const id = g.voiceStates.cache.get(userId)?.channelId;
        if (id) return id;
      }
      return undefined;
    },
    async join(info) {
      const guild = await client.guilds.fetch(info.guildId);
      const connection = joinVoiceChannel({
        channelId: info.channelId,
        guildId: info.guildId,
        adapterCreator: guild.voiceAdapterCreator,
        // She has to hear (receive) and speak.
        selfDeaf: false,
        selfMute: false,
      });
      // A networking error is emitted as 'error': without a listener Node throws and the daemon ends.
      connection.on('error', (e) => {
        logger.warn({ err: e }, 'voice connection error');
      });
      try {
        await entersState(connection, VoiceConnectionStatus.Ready, JOIN_MS);
      } catch (e) {
        connection.destroy();
        throw e;
      }
      const player = createAudioPlayer({
        behaviors: { noSubscriber: NoSubscriberBehavior.Play },
      });
      player.on('error', (e) => {
        logger.warn({ err: e }, 'voice playback error');
      });
      connection.subscribe(player);
      const closed: ((reason: string) => void)[] = [];
      let done = false;
      const close = (reason: string): void => {
        if (done) return;
        done = true;
        player.stop(true);
        for (const h of closed) h(reason);
      };
      connection.on(VoiceConnectionStatus.Disconnected, () => {
        // A move or a short network drop reconnects by itself; anything else ends the connection.
        Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, RECONNECT_MS),
          entersState(connection, VoiceConnectionStatus.Connecting, RECONNECT_MS),
        ]).catch(() => {
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
          close('disconnected');
        });
      });
      connection.on(VoiceConnectionStatus.Destroyed, () => {
        close('destroyed');
      });
      const port: VoiceConnectionPort = {
        channelId: info.channelId,
        onSpeakingStart(handler) {
          connection.receiver.speaking.on('start', handler);
        },
        subscribe(userId, handler) {
          const stream = connection.receiver.subscribe(userId, {
            end: { behavior: EndBehaviorType.Manual },
          });
          const onData = (b: Buffer): void => {
            handler(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
          };
          stream.on('data', onData);
          stream.on('error', (e) => {
            logger.debug({ err: e }, 'voice receive stream error');
          });
          return () => {
            stream.off('data', onData);
            stream.destroy();
          };
        },
        async play(pcm, signal, input) {
          if (signal.aborted) return;
          async function* buffers(): AsyncIterable<Buffer> {
            for await (const c of pcm) yield Buffer.from(c.buffer, c.byteOffset, c.byteLength);
          }
          const resource = createAudioResource(Readable.from(buffers(), { objectMode: false }), {
            inputType: input === 'raw' ? StreamType.Raw : StreamType.Arbitrary,
          });
          const stop = (): void => {
            player.stop(true);
          };
          signal.addEventListener('abort', stop, { once: true });
          try {
            player.play(resource);
            await entersState(player, AudioPlayerStatus.Playing, 10_000).catch(() => undefined);
            if (player.state.status !== AudioPlayerStatus.Idle)
              await new Promise<void>((resolve) => {
                const onIdle = (): void => {
                  player.off(AudioPlayerStatus.Idle, onIdle);
                  resolve();
                };
                player.on(AudioPlayerStatus.Idle, onIdle);
              });
          } finally {
            signal.removeEventListener('abort', stop);
          }
        },
        members() {
          const ch = client.channels.cache.get(info.channelId);
          if (
            !ch ||
            (ch.type !== ChannelType.GuildVoice && ch.type !== ChannelType.GuildStageVoice)
          )
            return [];
          return [...ch.members.values()].map((m) => ({
            id: m.id,
            displayName: m.displayName,
            bot: m.user.bot,
          }));
        },
        onClosed(handler) {
          closed.push(handler);
        },
        destroy() {
          done = true;
          player.stop(true);
          try {
            connection.destroy();
          } catch (e) {
            logger.debug({ err: toError(e) }, 'voice connection was already gone');
          }
        },
      };
      return port;
    },
  };
}
