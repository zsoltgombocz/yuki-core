import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  flushMicrotasks,
  unwrap,
} from '@yuki/kernel';
import { createEventBus, createEventFactory, type YukiEvent } from '@yuki/events';
import {
  PUBLIC,
  createPersonRepository,
  createSqliteEventStore,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import type { ReplyDelta } from '@yuki/voice';
import OpusScript from 'opusscript';
import { describe, expect, it } from 'vitest';
import {
  createDiscordVoice,
  createOpusScriptDecoder,
  createPcmUpsampler,
  spokenPart,
  type DiscordVoiceConfig,
  type DiscordVoiceNotice,
} from '../src/index.js';
import {
  VOICE_BOT_ID,
  createFakeSynth,
  createFakeTranscriber,
  createFakeVoiceGateway,
  passDecoder,
} from './fake-voice.js';

const OWNER = '1000000000000000001';
const TAYLOR = '222222222222222222';
const STRANGER = '999999999999999999';
const BOT = '777777777777777777';
const LOUNGE = '500000000000000001';
const STUDIO = '500000000000000002';
const OTHER = '500000000000000003';

function voiceConfig(over: Partial<DiscordVoiceConfig> = {}): DiscordVoiceConfig {
  return {
    enabled: true,
    channels: [
      { id: LOUNGE, visibility: 'public' },
      { id: STUDIO, visibility: 'private', audience: [`discord:${OWNER}`, `discord:${TAYLOR}`] },
    ],
    summoners: [],
    idle_leave_minutes: 10,
    listen_to: 'owner_only',
    listen_allowlist: [],
    language: null,
    barge_in_ms: 300,
    end_of_turn_ms: 800,
    speaker_idle_seconds: 30,
    tts_sample_rate: 24000,
    stt_sample_rate: 16000,
    conversation: {
      mode: 'addressed',
      aliases: [],
      active_window_minutes: 15,
      min_gap_seconds: 45,
      max_turns_per_10min: 4,
      lull_after_seconds: 120,
      fairness_last_turns: 3,
    },
    ...over,
  };
}

function setup(over: Partial<DiscordVoiceConfig> = {}) {
  const clock = createFakeClock('2026-12-28T09:00:00Z');
  const ids = createIdGenerator({ clock });
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const logger = createNullLogger();
  const bus = createEventBus({ store: createSqliteEventStore(db), logger });
  const published: YukiEvent[] = [];
  bus.subscribe('probe', (e) => {
    published.push(e);
    return undefined;
  });
  const gateway = createFakeVoiceGateway({
    channels: [
      { channelId: LOUNGE, guildId: '1', name: 'lounge' },
      { channelId: STUDIO, guildId: '1', name: 'studio' },
      { channelId: OTHER, guildId: '1', name: 'other' },
    ],
    members: [
      { id: OWNER, displayName: 'Morgan', bot: false },
      { id: TAYLOR, displayName: 'Taylor', bot: false },
      { id: STRANGER, displayName: 'Stranger', bot: false },
      { id: BOT, displayName: 'Musicbot', bot: true },
      { id: VOICE_BOT_ID, displayName: 'Yuki', bot: true },
    ],
  });
  const transcriber = createFakeTranscriber();
  const synth = createFakeSynth();
  const bargeIns: string[] = [];
  const speakingSignals: [string, string][] = [];
  const notices: DiscordVoiceNotice[] = [];
  const voice = createDiscordVoice({
    config: { ownerId: `discord:${OWNER}`, voice: voiceConfig(over), sttLanguage: 'en' },
    gateway,
    transcriber,
    synth,
    decoder: passDecoder,
    persons: createPersonRepository(db, { clock }),
    events: createEventFactory({ clock, ids, timezone: 'Europe/Budapest' }),
    publisher: bus,
    clock,
    logger,
    onBargeIn: (lane) => bargeIns.push(lane),
    onSpeaking: (lane, person) => speakingSignals.push([lane, person]),
    notify: (n) => notices.push(n),
  });
  const messages = async (): Promise<Extract<YukiEvent, { kind: 'message' }>[]> => {
    await flushMicrotasks();
    return published.filter((e) => e.kind === 'message');
  };
  return {
    clock,
    gateway,
    transcriber,
    synth,
    voice,
    bargeIns,
    speakingSignals,
    notices,
    messages,
  };
}

async function* reply(...clauses: string[]): AsyncIterable<ReplyDelta> {
  for (const text of clauses) yield await Promise.resolve({ type: 'text' as const, text });
  yield { type: 'control', value: 'end' };
}

describe('Discord voice: joining and leaving', () => {
  it('the owner summons her into the channel they are in; a stranger gets no answer', async () => {
    const t = setup();
    t.gateway.userChannels.set(OWNER, STUDIO);
    expect(await t.voice.command(STRANGER, '!voice join')).toBeNull();
    expect(t.gateway.ports).toHaveLength(0);
    expect(await t.voice.command(OWNER, '!voice join')).toBe('Joined the voice channel studio.');
    expect(t.voice.connectedLane()).toBe(`discord:voice:${STUDIO}`);
    expect(t.notices).toContainEqual({
      type: 'voice_joined',
      channelId: STUDIO,
      by: `discord:${OWNER}`,
    });
    expect(await t.voice.command(STRANGER, '!voice leave')).toBeNull();
    expect(t.voice.connectedLane()).toBeDefined();
    expect(await t.voice.command(OWNER, '!voice leave')).toBe('Left the voice channel.');
    expect(t.voice.connectedLane()).toBeUndefined();
    expect(t.gateway.last().destroyed).toBe(true);
  });

  it('summoners may, unconfigured channels and a switched-off voice are refused', async () => {
    const t = setup({ summoners: [TAYLOR] });
    expect(unwrap(await t.voice.join({ userId: TAYLOR }, LOUNGE)).name).toBe('lounge');
    const other = await t.voice.join({ userId: TAYLOR }, OTHER);
    expect(other.ok ? '' : other.error.code).toBe('channel_not_allowed');
    const off = setup({ enabled: false });
    const r = await off.voice.join('owner', LOUNGE);
    expect(r.ok ? '' : r.error.code).toBe('voice_disabled');
    // Two channels and the owner in none: she has to be told which one.
    const t2 = setup();
    const none = await t2.voice.join('owner');
    expect(none.ok ? '' : none.error.code).toBe('no_channel');
    expect(await t2.voice.command(OWNER, 'hello there')).toBeUndefined();
  });

  it('leaves on her own after the idle time without speech', async () => {
    const t = setup({ idle_leave_minutes: 5 });
    unwrap(await t.voice.join('owner', LOUNGE));
    await t.clock.advanceAsync(4 * 60_000);
    t.gateway.last().speak(OWNER);
    t.gateway.last().packet(OWNER);
    await t.clock.advanceAsync(2 * 60_000);
    expect(t.voice.connectedLane()).toBeDefined();
    await t.clock.advanceAsync(4 * 60_000);
    expect(t.voice.connectedLane()).toBeUndefined();
    expect(t.notices.at(-1)).toEqual({ type: 'voice_left', channelId: LOUNGE, reason: 'idle' });
  });
});

describe('Discord voice: ears', () => {
  it('a final transcript becomes a voice message from the speaker in the voice lane (public channel)', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    port.packet(OWNER);
    expect(t.transcriber.sessions).toHaveLength(1);
    const s = t.transcriber.sessions[0];
    expect(s?.pushed).toHaveLength(2);
    expect(s?.format).toEqual({ encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 });
    expect(s?.language).toBe('en');
    s?.final('hello');
    s?.final(' are you there?');
    s?.endOfTurn();
    const [m, ...rest] = await t.messages();
    expect(rest).toHaveLength(0);
    expect(m).toMatchObject({
      kind: 'message',
      source: 'discord_voice',
      channel: `discord:voice:${LOUNGE}`,
      person: { id: `discord:${OWNER}`, name: 'Morgan' },
      text: 'hello are you there?',
      addressed: true,
      visibility: PUBLIC,
    });
    expect(t.speakingSignals[0]).toEqual([`discord:voice:${LOUNGE}`, `discord:${OWNER}`]);
  });

  it('a private voice channel keeps its audience; without an end-of-turn signal the quiet ends the turn', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', STUDIO));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    t.transcriber.sessions[0]?.final('just me');
    await t.clock.advanceAsync(500);
    expect(await t.messages()).toHaveLength(0);
    await t.clock.advanceAsync(400);
    const [m] = await t.messages();
    expect(m?.visibility).toEqual(privateTo(`discord:${OWNER}`, `discord:${TAYLOR}`));
    expect(m?.text).toBe('just me');
  });

  it('each speaker has their own transcriber session (everyone in the channel)', async () => {
    const t = setup({ listen_to: 'everyone_in_channel' });
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.speak(TAYLOR);
    port.packet(OWNER, new Uint8Array([1]));
    port.packet(TAYLOR, new Uint8Array([2]));
    port.packet(TAYLOR, new Uint8Array([3]));
    expect(t.transcriber.sessions).toHaveLength(2);
    const [a, b] = t.transcriber.sessions;
    expect(a?.pushed.map((p) => p[0])).toEqual([1]);
    expect(b?.pushed.map((p) => p[0])).toEqual([2, 3]);
    b?.final('hi from Taylor');
    b?.endOfTurn();
    a?.final('hi from Morgan');
    a?.endOfTurn();
    const msgs = await t.messages();
    expect(msgs.map((m) => [m.person.id, m.text])).toEqual([
      [`discord:${TAYLOR}`, 'hi from Taylor'],
      [`discord:${OWNER}`, 'hi from Morgan'],
    ]);
  });

  it('listen_to decides whose audio is decoded; bots and herself never are', async () => {
    const owner = setup();
    unwrap(await owner.voice.join('owner', LOUNGE));
    let port = owner.gateway.last();
    port.speak(TAYLOR);
    port.packet(TAYLOR);
    expect(port.subscribed.has(TAYLOR)).toBe(false);
    expect(owner.transcriber.sessions).toHaveLength(0);

    const allow = setup({ listen_to: 'allowlist', listen_allowlist: [TAYLOR] });
    unwrap(await allow.voice.join('owner', LOUNGE));
    port = allow.gateway.last();
    for (const u of [TAYLOR, STRANGER]) {
      port.speak(u);
      port.packet(u);
    }
    expect([...port.subscribed]).toEqual([TAYLOR]);

    const all = setup({ listen_to: 'everyone_in_channel' });
    unwrap(await all.voice.join('owner', LOUNGE));
    port = all.gateway.last();
    for (const u of [BOT, VOICE_BOT_ID]) {
      port.speak(u);
      port.packet(u);
    }
    expect(port.subscribed.size).toBe(0);
    expect(all.transcriber.sessions).toHaveLength(0);
    expect(all.voice.status().listeners).toEqual(['Morgan', 'Taylor', 'Stranger']);
  });

  it('in a group voice room an utterance is not addressed by itself', async () => {
    const t = setup({
      conversation: { ...voiceConfig().conversation, mode: 'group' },
    });
    unwrap(await t.voice.join('owner', LOUNGE));
    t.gateway.last().speak(OWNER);
    t.gateway.last().packet(OWNER);
    t.transcriber.sessions[0]?.final('anyone seen the match');
    t.transcriber.sessions[0]?.endOfTurn();
    expect((await t.messages())[0]?.addressed).toBe(false);
  });

  it('a silent speaker’s session is closed (billing stops) and opens again when they speak', async () => {
    const t = setup({ speaker_idle_seconds: 10 });
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.voice.status().sessions).toBe(1);
    await t.clock.advanceAsync(10_000);
    expect(t.transcriber.sessions[0]?.ended).toBe(true);
    expect(t.voice.status().sessions).toBe(0);
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.transcriber.sessions).toHaveLength(2);
  });
});

describe('Discord voice: mouth, floor and barge-in', () => {
  it('speaks a reply clause by clause in her voice; the floor is hers while she talks', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const lane = `discord:voice:${LOUNGE}`;
    const port = t.gateway.last();
    port.hold = true;
    const ac = new AbortController();
    const done = t.voice.sink.speak(reply('Hi there. ', 'How are you?'), {
      lane,
      voice: 'v1',
      signal: ac.signal,
    });
    await flushMicrotasks();
    expect(t.voice.floor(lane)).toBe('speaking');
    port.hold = false;
    port.release();
    const r = await done;
    expect(r).toEqual({ spokenText: 'Hi there. How are you?', interrupted: false });
    expect(t.synth.clauses).toEqual(['Hi there. ', 'How are you?']);
    expect(t.synth.opts[0]).toEqual({
      voice: 'v1',
      format: { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 },
    });
    // 100 samples at 24 kHz mono → 200 samples at 48 kHz stereo (4 bytes each).
    expect(port.played[0]?.length).toBe(800);
    expect(t.voice.floor(lane)).toBe('idle');
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.voice.floor(lane)).toBe('listening');
    await t.clock.advanceAsync(1500);
    expect(t.voice.floor(lane)).toBe('idle');
  });

  it('a listened person talking over her stops her voice and cuts the reply; only what was said counts', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const lane = `discord:voice:${LOUNGE}`;
    const port = t.gateway.last();
    port.hold = true;
    const done = t.voice.sink.speak(
      reply('One two three four five six seven eight nine ten. ', 'More words here.'),
      { lane, voice: 'v1', signal: new AbortController().signal },
    );
    await flushMicrotasks();
    port.release();
    await flushMicrotasks();
    // A short noise (under barge_in_ms) does not cut her off.
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.bargeIns).toHaveLength(0);
    for (let i = 0; i < 15; i++) port.packet(OWNER);
    expect(t.bargeIns).toEqual([lane]);
    const r = await done;
    expect(r.interrupted).toBe(true);
    expect(r.spokenText.length).toBeLessThan('One two three four five six seven'.length + 50);
    expect('One two three four five six seven eight nine ten. More words here.').toContain(
      r.spokenText,
    );
    expect(t.notices).toContainEqual({
      type: 'voice_barge_in',
      lane,
      person: `discord:${OWNER}`,
    });
  });

  it('someone she does not listen to cannot barge in', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    const lane = `discord:voice:${LOUNGE}`;
    void t.voice.sink.speak(reply('Hello. '), {
      lane,
      voice: 'v1',
      signal: new AbortController().signal,
    });
    await flushMicrotasks();
    port.speak(STRANGER);
    for (let i = 0; i < 30; i++) port.packet(STRANGER);
    expect(t.bargeIns).toHaveLength(0);
    expect(t.voice.floor(lane)).toBe('speaking');
    port.hold = false;
    port.release();
  });

  it('an interrupt in the reply stream or an aborted signal stops her voice', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const lane = `discord:voice:${LOUNGE}`;
    async function* cut(): AsyncIterable<ReplyDelta> {
      yield await Promise.resolve({ type: 'text' as const, text: 'First part. ' });
      yield { type: 'control', value: 'interrupt' };
    }
    const r = await t.voice.sink.speak(cut(), {
      lane,
      voice: 'v1',
      signal: new AbortController().signal,
    });
    expect(r.interrupted).toBe(true);
    const ac = new AbortController();
    ac.abort();
    expect(await t.voice.sink.speak(reply('x'), { lane, voice: 'v1', signal: ac.signal })).toEqual({
      spokenText: '',
      interrupted: true,
    });
    // Another lane (she is not there) says nothing.
    expect(
      await t.voice.sink.speak(reply('x'), {
        lane: `discord:voice:${STUDIO}`,
        voice: 'v1',
        signal: new AbortController().signal,
      }),
    ).toEqual({ spokenText: '', interrupted: false });
  });
});

describe('voice audio helpers', () => {
  it('upsamples mono PCM to 48 kHz stereo across chunk borders', () => {
    const up = createPcmUpsampler(16000);
    const a = up(new Uint8Array([0x10, 0x00, 0x20])); // one sample and half of the next
    expect(a.length).toBe(3 * 4);
    const b = up(new Uint8Array([0x00]));
    const v = new DataView(b.buffer);
    expect(v.getInt16(8, true)).toBe(0x20);
    expect(v.getInt16(10, true)).toBe(0x20);
    expect(() => createPcmUpsampler(22050)).toThrow();
  });

  it('decodes a Discord Opus frame straight to 16 kHz mono for the transcriber', () => {
    const enc = new OpusScript(48000, 2, OpusScript.Application.VOIP);
    const packet = enc.encode(Buffer.alloc(960 * 2 * 2), 960);
    enc.delete();
    const dec = createOpusScriptDecoder(16000, 1);
    expect(dec.decode(packet).length).toBe(320 * 2);
    dec.close();
  });

  it('the spoken part is cut back to a whole word', () => {
    const text = 'one two three four';
    expect(spokenPart(text, 0, 100, true)).toBe('');
    expect(spokenPart(text, 100, 100, true)).toBe(text);
    expect(spokenPart(text, 50, 100, true)).toBe('one two');
  });
});
