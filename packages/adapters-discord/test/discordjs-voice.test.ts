import type { EventEmitter } from 'node:events';
import { createNullLogger } from '@yuki/kernel';
import type { Client } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

/** The last connection the mocked library made. */
const made = vi.hoisted((): { connection?: EventEmitter } => ({}));

vi.mock('@discordjs/voice', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeConnection extends EventEmitter {
    state = { status: 'ready' };
    receiver = { speaking: new EventEmitter(), subscribe: () => new EventEmitter() };
    subscribe = (): void => undefined;
    destroy = (): void => {
      this.state = { status: 'destroyed' };
    };
  }
  class FakePlayer extends EventEmitter {
    state = { status: 'idle' };
    stop = (): boolean => true;
    play = (): void => undefined;
  }
  return {
    AudioPlayerStatus: { Idle: 'idle', Playing: 'playing' },
    EndBehaviorType: { Manual: 0 },
    NoSubscriberBehavior: { Play: 'play' },
    StreamType: { Raw: 'raw', Arbitrary: 'arbitrary' },
    VoiceConnectionStatus: {
      Ready: 'ready',
      Signalling: 'signalling',
      Connecting: 'connecting',
      Disconnected: 'disconnected',
      Destroyed: 'destroyed',
    },
    joinVoiceChannel: () => {
      const c = new FakeConnection();
      made.connection = c;
      return c;
    },
    entersState: () => Promise.resolve(),
    createAudioPlayer: () => new FakePlayer(),
    createAudioResource: () => ({}),
  };
});

const { createDiscordJsVoice } = await import('../src/voice/discordjs-voice.js');

describe('the @discordjs/voice gateway', () => {
  it('a networking error on the connection is logged, never thrown (it would end the process)', async () => {
    const client = {
      guilds: { fetch: () => Promise.resolve({ voiceAdapterCreator: () => ({}) }) },
    } as unknown as Client;
    const gw = createDiscordJsVoice({ client, logger: createNullLogger() });
    const port = await gw.join({ channelId: '1', guildId: '2', name: 'room' });
    expect(made.connection).toBeDefined();
    expect(() => made.connection?.emit('error', new Error('udp socket closed'))).not.toThrow();
    port.destroy();
  });
});
