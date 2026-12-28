import OpusScript from 'opusscript';
import { createFakeClock, createNullLogger, flushMicrotasks, unwrap } from '@yuki/kernel';
import { PUBLIC, createPersonRepository, migrate, openDatabase, privateTo } from '@yuki/memory';
import { createVoiceSink, type AudioFormat, type ReplyDelta } from '@yuki/voice';
import { describe, expect, it } from 'vitest';
import {
  createDiscordVoice,
  createOpusScriptDecoder,
  createPcmConverter,
  type DiscordVoiceConfig,
  type DiscordVoiceNotice,
} from '../src/index.js';
import {
  VOICE_BOT_ID,
  createFakeListener,
  createFakeSynth,
  createFakeVoiceGateway,
  passDecoder,
} from './fake-voice.js';

const OWNER = '1000000000000000001';
const TAYLOR = '222222222222222222';
const STRANGER = '999999999999999999';
const BOT = '777777777777777777';
const GUILD = '400000000000000001';
const LOUNGE = '500000000000000001';
const STUDIO = '500000000000000002';
const OTHER = '500000000000000003';
const LOUNGE_LANE = `discord:voice:${GUILD}:${LOUNGE}`;
const PCM_24K: AudioFormat = { encoding: 'pcm_s16le', sampleRate: 24000, channels: 1 };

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
    barge_in_ms: 300,
    barge_in: 'words',
    speaker_idle_seconds: 30,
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

function setup(over: Partial<DiscordVoiceConfig> = {}, output: AudioFormat = PCM_24K) {
  const clock = createFakeClock('2026-12-28T09:00:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const gateway = createFakeVoiceGateway({
    channels: [
      { channelId: LOUNGE, guildId: GUILD, name: 'lounge' },
      { channelId: STUDIO, guildId: GUILD, name: 'studio' },
      { channelId: OTHER, guildId: GUILD, name: 'other' },
    ],
    members: [
      { id: OWNER, displayName: 'Morgan', bot: false },
      { id: TAYLOR, displayName: 'Taylor', bot: false },
      { id: STRANGER, displayName: 'Stranger', bot: false },
      { id: BOT, displayName: 'Musicbot', bot: true },
      { id: VOICE_BOT_ID, displayName: 'Yuki', bot: true },
    ],
  });
  const listener = createFakeListener();
  const bargeIns: string[] = [];
  const speakingSignals: [string, string][] = [];
  const notices: DiscordVoiceNotice[] = [];
  const voice = createDiscordVoice({
    config: { ownerId: `discord:${OWNER}`, voice: voiceConfig(over), output },
    gateway,
    listener,
    decoder: passDecoder,
    persons: createPersonRepository(db, { clock }),
    clock,
    logger: createNullLogger(),
    onBargeIn: (lane) => bargeIns.push(lane),
    onSpeaking: (lane, person) => speakingSignals.push([lane, person]),
    notify: (n) => notices.push(n),
  });
  return { clock, gateway, listener, voice, bargeIns, speakingSignals, notices };
}

async function* chunks(...cs: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const c of cs) yield await Promise.resolve(c);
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
    expect(t.voice.connectedLane()).toBe(`discord:voice:${GUILD}:${STUDIO}`);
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

  it('a lost connection ends the call', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    t.gateway.last().close('kicked');
    expect(t.voice.connectedLane()).toBeUndefined();
    expect(t.notices.at(-1)).toEqual({ type: 'voice_left', channelId: LOUNGE, reason: 'closed' });
  });
});

describe('Discord voice: ears', () => {
  it('a listened speaker gets a listening session for the voice lane: who, what format, the channel’s visibility', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    port.packet(OWNER);
    expect(t.listener.sessions).toHaveLength(1);
    const s = t.listener.sessions[0];
    expect(s?.opts).toEqual({
      lane: LOUNGE_LANE,
      speaker: { personId: `discord:${OWNER}`, name: 'Morgan' },
      format: { encoding: 'pcm_s16le', sampleRate: 16000, channels: 1 },
      visibility: PUBLIC,
      addressed: true,
    });
    expect(s?.pushed).toHaveLength(2);
    expect(t.speakingSignals[0]).toEqual([LOUNGE_LANE, `discord:${OWNER}`]);
    expect(t.voice.status().lastHeardAt).toBe('2026-12-28T09:00:00.000Z');
  });

  it('a private voice channel keeps its audience only while nobody else is in the room; a group voice room is not addressed by itself', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', STUDIO));
    const port = t.gateway.last();
    // Only the audience (and bots) in the room.
    port.members_ = port.members_.filter((m) => m.id !== STRANGER);
    port.speak(OWNER);
    port.packet(OWNER);
    const session = t.listener.sessions[0];
    expect(session?.opts.visibility).toEqual(privateTo(`discord:${OWNER}`, `discord:${TAYLOR}`));
    // Someone outside the audience joins: they hear her out loud, so the room is public now
    // (public context only, the output guard on every clause), even for the owner's own words.
    port.members_ = [...port.members_, { id: STRANGER, displayName: 'Stranger', bot: false }];
    expect(session?.visibilityNow()).toEqual(PUBLIC);
    port.members_ = port.members_.filter((m) => m.id !== STRANGER);
    expect(session?.visibilityNow()).toEqual(privateTo(`discord:${OWNER}`, `discord:${TAYLOR}`));
    const g = setup({ conversation: { ...voiceConfig().conversation, mode: 'group' } });
    unwrap(await g.voice.join('owner', LOUNGE));
    g.gateway.last().speak(OWNER);
    g.gateway.last().packet(OWNER);
    expect(g.listener.sessions[0]?.opts.addressed).toBe(false);
  });

  it('a session the provider closed is replaced at the next packet, so the next words are heard', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.listener.sessions).toHaveLength(1);
    const first = t.listener.sessions[0];
    if (first) first.providerClosed = true;
    port.packet(OWNER);
    expect(t.listener.sessions).toHaveLength(2);
    expect(first?.pushed).toHaveLength(1);
    expect(t.listener.sessions[1]?.pushed).toHaveLength(1);
  });

  it('each speaker has their own session (everyone in the channel), audio routed by speaker', async () => {
    const t = setup({ listen_to: 'everyone_in_channel' });
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.speak(TAYLOR);
    port.packet(OWNER, new Uint8Array([1]));
    port.packet(TAYLOR, new Uint8Array([2]));
    port.packet(TAYLOR, new Uint8Array([3]));
    expect(t.listener.sessions.map((s) => s.opts.speaker.personId)).toEqual([
      `discord:${OWNER}`,
      `discord:${TAYLOR}`,
    ]);
    const [a, b] = t.listener.sessions;
    expect(a?.pushed.map((p) => p[0])).toEqual([1]);
    expect(b?.pushed.map((p) => p[0])).toEqual([2, 3]);
  });

  it('listen_to decides whose audio is decoded; bots and herself never are', async () => {
    const owner = setup();
    unwrap(await owner.voice.join('owner', LOUNGE));
    let port = owner.gateway.last();
    port.speak(TAYLOR);
    port.packet(TAYLOR);
    expect(port.subscribed.has(TAYLOR)).toBe(false);
    expect(owner.listener.sessions).toHaveLength(0);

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
    expect(all.listener.sessions).toHaveLength(0);
    expect(all.voice.status().listeners).toEqual(['Morgan', 'Taylor', 'Stranger']);
  });

  it('a silent speaker’s session is closed (billing stops) and opens again when they speak', async () => {
    const t = setup({ speaker_idle_seconds: 10 });
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.voice.status().sessions).toBe(1);
    await t.clock.advanceAsync(10_000);
    expect(t.listener.sessions[0]?.ended).toBe(true);
    expect(t.voice.status().sessions).toBe(0);
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.listener.sessions).toHaveLength(2);
  });
});

describe('Discord voice: mouth, floor and barge-in', () => {
  it('plays her voice converted to Discord’s 48 kHz stereo; the floor is hers while she talks', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    const done = t.voice.play(
      LOUNGE_LANE,
      chunks(new Uint8Array(200), new Uint8Array(200)),
      new AbortController().signal,
    );
    await flushMicrotasks();
    expect(t.voice.floor(LOUNGE_LANE)).toBe('speaking');
    expect(t.voice.status().floor).toBe('speaking');
    port.hold = false;
    port.release();
    await done;
    // 100 samples at 24 kHz mono → 200 samples at 48 kHz stereo (4 bytes each).
    expect(port.played.map((c) => c.length)).toEqual([800, 800]);
    expect(port.inputs).toEqual(['raw']);
    expect(t.voice.floor(LOUNGE_LANE)).toBe('idle');
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.voice.floor(LOUNGE_LANE)).toBe('listening');
    await t.clock.advanceAsync(1500);
    expect(t.voice.floor(LOUNGE_LANE)).toBe('idle');
  });

  it('leaving mid-reply ends playback as an early stop, so the rest of the reply is not counted as said', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    const done = t.voice.play(
      LOUNGE_LANE,
      chunks(new Uint8Array(200), new Uint8Array(200)),
      new AbortController().signal,
    );
    await flushMicrotasks();
    expect(await t.voice.command(OWNER, '!voice leave')).toBe('Left the voice channel.');
    await expect(done).rejects.toThrow('stopped early');
    expect(port.played).toHaveLength(1);
  });

  it('MP3 (the request fallback) goes to the player as it is, for FFmpeg; another lane is refused', async () => {
    const t = setup({}, { encoding: 'mp3', sampleRate: 24000, channels: 1 });
    unwrap(await t.voice.join('owner', LOUNGE));
    await t.voice.play(
      LOUNGE_LANE,
      chunks(new Uint8Array([9, 9, 9])),
      new AbortController().signal,
    );
    expect(t.gateway.last().inputs).toEqual(['arbitrary']);
    expect(t.gateway.last().played[0]).toEqual(new Uint8Array([9, 9, 9]));
    await expect(
      t.voice.play(`discord:voice:${GUILD}:${STUDIO}`, chunks(), new AbortController().signal),
    ).rejects.toThrow();
  });

  it('with barge_in audio, a listened person talking over her stops her voice and cuts the reply; the sink keeps only what she said', async () => {
    const t = setup({ barge_in: 'audio' });
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    // The lane's interrupt, as the orchestrator aborts it on a barge-in.
    const lane = new AbortController();
    const sink = createVoiceSink({
      synth: createFakeSynth(),
      format: PCM_24K,
      play: (l, audio, signal) => t.voice.play(l, audio, signal),
      clock: t.clock,
      logger: createNullLogger(),
    });
    const done = sink.speak(
      reply('One two three four five six. ', 'Seven eight nine ten eleven twelve. ', 'More.'),
      { lane: LOUNGE_LANE, voice: 'v1', signal: lane.signal },
    );
    await flushMicrotasks();
    expect(port.played).toHaveLength(1);
    // A short noise (under barge_in_ms) does not cut her off.
    port.speak(OWNER);
    port.packet(OWNER);
    expect(t.bargeIns).toHaveLength(0);
    for (let i = 0; i < 15; i++) port.packet(OWNER);
    expect(t.bargeIns).toEqual([LOUNGE_LANE]);
    lane.abort();
    const r = await done;
    expect(r.interrupted).toBe(true);
    expect(r.spokenText).not.toContain('More.');
    expect(t.voice.floor(LOUNGE_LANE)).not.toBe('speaking');
    expect(t.notices).toContainEqual({
      type: 'voice_barge_in',
      lane: LOUNGE_LANE,
      person: `discord:${OWNER}`,
    });
  });

  it('with barge_in words (the default), sound alone never stops her: the listener does, on their words', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    void t.voice.play(LOUNGE_LANE, chunks(new Uint8Array(200)), new AbortController().signal);
    await flushMicrotasks();
    port.speak(OWNER);
    for (let i = 0; i < 30; i++) port.packet(OWNER);
    expect(t.bargeIns).toHaveLength(0);
  });

  it('someone she does not listen to cannot barge in', async () => {
    const t = setup();
    unwrap(await t.voice.join('owner', LOUNGE));
    const port = t.gateway.last();
    port.hold = true;
    const done = t.voice.play(
      LOUNGE_LANE,
      chunks(new Uint8Array(200)),
      new AbortController().signal,
    );
    await flushMicrotasks();
    port.speak(STRANGER);
    for (let i = 0; i < 30; i++) port.packet(STRANGER);
    expect(t.bargeIns).toHaveLength(0);
    expect(t.voice.floor(LOUNGE_LANE)).toBe('speaking');
    port.hold = false;
    port.release();
    await done;
  });
});

describe('voice audio helpers', () => {
  it('converts mono or stereo PCM to 48 kHz stereo across chunk borders', () => {
    const up = createPcmConverter(16000);
    const a = up(new Uint8Array([0x10, 0x00, 0x20])); // one sample and half of the next
    expect(a.length).toBe(3 * 4);
    const b = up(new Uint8Array([0x00]));
    const v = new DataView(b.buffer);
    expect(v.getInt16(8, true)).toBe(0x20);
    expect(v.getInt16(10, true)).toBe(0x20);
    const stereo = createPcmConverter(48000, 2)(new Uint8Array([1, 0, 2, 0]));
    expect([...stereo]).toEqual([1, 0, 2, 0]);
    expect(() => createPcmConverter(22050)).toThrow();
  });

  it('decodes a Discord Opus frame straight to 16 kHz mono for the transcriber', () => {
    const enc = new OpusScript(48000, 2, OpusScript.Application.VOIP);
    const packet = enc.encode(Buffer.alloc(960 * 2 * 2), 960);
    enc.delete();
    const dec = createOpusScriptDecoder(16000, 1);
    expect(dec.decode(packet).length).toBe(320 * 2);
    dec.close();
  });
});
