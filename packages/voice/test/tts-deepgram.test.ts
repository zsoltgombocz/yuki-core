import { describe, expect, it } from 'vitest';
import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { createDeepgramSynth } from '../src/tts-deepgram.js';
import { speechFromSynth } from '../src/speech.js';
import { fakeBudget, fakeCalls, fakeSockets, settle } from './helpers.js';

const PCM48K = { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 } as const;

const make = (over: Partial<Parameters<typeof createDeepgramSynth>[0]> = {}) => {
  const sockets = fakeSockets();
  const calls = fakeCalls();
  const clock = createFakeClock();
  const synth = createDeepgramSynth({
    calls,
    budget: fakeBudget(),
    clock,
    logger: createNullLogger(),
    socket: sockets.factory,
    apiKey: 'dg-key',
    url: 'wss://api.deepgram.com/v1/speak',
    usdPer1kChars: 0.03,
    ...over,
  });
  return { synth, sockets, calls, clock };
};

type Sent = { type: string; text?: string };

describe('deepgram aura synthesizer', () => {
  it('sends clauses as Speak, flushes at sentence ends, ends when every flush is answered', async () => {
    const { synth, sockets, calls } = make();
    const s = synth.stream({ voice: 'aura-2-thalia-en', format: PCM48K, speed: 1.2 });
    const sock = sockets.opened[0];
    expect(sock?.headers.authorization).toBe('Token dg-key');
    const url = new URL(sock?.url ?? '');
    expect(url.pathname).toBe('/v1/speak');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model: 'aura-2-thalia-en',
      encoding: 'linear16',
      sample_rate: '48000',
      speed: '1.2',
    });
    // Text before the socket opens waits, in order.
    s.pushText('Hi there,');
    s.pushText('how was it?');
    expect(sock?.sent).toHaveLength(0);
    sock?.open();
    expect((sock?.jsonSent() as Sent[]).map((m) => m.type)).toEqual(['Speak', 'Speak', 'Flush']);
    expect((sock?.jsonSent()[0] as Sent).text).toBe('Hi there, ');
    sock?.binary([1, 2]);
    sock?.json({ type: 'Flushed', sequence_id: 0 });
    s.pushText('Tell me');
    s.end();
    expect((sock?.jsonSent() as Sent[]).map((m) => m.type)).toEqual([
      'Speak',
      'Speak',
      'Flush',
      'Speak',
      'Flush',
    ]);
    sock?.binary([3]);
    sock?.json({ type: 'Flushed', sequence_id: 1 });
    const got: number[][] = [];
    for await (const c of s.audio) got.push([...c]);
    expect(got).toEqual([[1, 2], [3]]);
    expect(sock?.jsonSent().at(-1)).toEqual({ type: 'Close' });
    expect(sock?.closedByClient).toBe(true);
    const chars = 'Hi there,how was it?Tell me'.length;
    expect(calls.rows[0]).toMatchObject({
      role: 'tts',
      model: 'deepgram/aura-2-thalia-en',
      outcome: 'ok',
      inputTokens: chars,
    });
    expect(calls.rows[0]?.costUsd).toBeCloseTo((chars * 0.03) / 1000, 9);
  });

  it('keeps flushes within the minute limit, always leaving one for the end', () => {
    const { synth, sockets } = make({ flushesPerMinute: 4 });
    const s = synth.stream({ voice: 'v-1', format: PCM48K });
    const sock = sockets.opened[0];
    sock?.open();
    for (let i = 0; i < 5; i++) s.pushText(`Sentence ${String(i)}.`);
    s.end();
    const flushes = (sock?.jsonSent() as Sent[]).filter((m) => m.type === 'Flush');
    // Two during the reply (two kept back), one at the end for the rest.
    expect(flushes).toHaveLength(3);
  });

  it('refuses a format it cannot speak (MP3, stereo, an odd rate)', async () => {
    const { synth, sockets } = make();
    for (const format of [
      { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
      { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 2 },
      { encoding: 'pcm_s16le', sampleRate: 44_100, channels: 1 },
    ] as const) {
      const s = synth.stream({ voice: 'v-1', format });
      const got: Uint8Array[] = [];
      for await (const c of s.audio) got.push(c);
      expect(got).toHaveLength(0);
    }
    expect(sockets.opened).toHaveLength(0);
  });

  it('an error from Deepgram ends the audio in an error, recorded with its code', async () => {
    const { synth, sockets, calls } = make();
    const s = synth.stream({ voice: 'v-1', format: PCM48K });
    const sock = sockets.opened[0];
    sock?.open();
    s.pushText('First clause.');
    sock?.binary([1]);
    sock?.json({ err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials.' });
    const got: number[][] = [];
    await expect(
      (async () => {
        for await (const c of s.audio) got.push([...c]);
      })(),
    ).rejects.toThrow('ended early');
    expect(got).toEqual([[1]]);
    expect(calls.rows[0]).toMatchObject({ outcome: 'error', error: 'INVALID_AUTH' });
  });

  it('an abort ends the audio, closes the socket and records the characters sent', async () => {
    const { synth, sockets, calls } = make();
    const ac = new AbortController();
    const s = synth.stream({ voice: 'v-1', format: PCM48K, signal: ac.signal });
    const sock = sockets.opened[0];
    sock?.open();
    s.pushText('A long sentence.');
    ac.abort();
    const got: Uint8Array[] = [];
    for await (const c of s.audio) got.push(c);
    expect(got).toHaveLength(0);
    expect(sock?.closedByClient).toBe(true);
    expect(calls.rows[0]).toMatchObject({ outcome: 'interrupted', inputTokens: 16 });
  });

  it('gives up when the last audio never comes', async () => {
    const { synth, sockets, calls, clock } = make({ endTimeoutMs: 5000 });
    const s = synth.stream({ voice: 'v-1', format: PCM48K });
    sockets.opened[0]?.open();
    s.pushText('Hello.');
    s.end();
    clock.advance(5000);
    await expect(
      (async () => {
        const got: Uint8Array[] = [];
        for await (const c of s.audio) got.push(c);
      })(),
    ).rejects.toThrow('ended early');
    expect(calls.rows[0]).toMatchObject({ outcome: 'error', error: 'end timeout' });
  });

  it('a connection opened ahead for the same voice and format is used by the next reply', () => {
    const { synth, sockets } = make({ warmVoice: 'v-1', warmFormat: PCM48K });
    synth.warm();
    synth.warm();
    expect(sockets.opened).toHaveLength(1);
    sockets.opened[0]?.open();
    const s = synth.stream({ voice: 'v-1', format: PCM48K });
    expect(sockets.opened).toHaveLength(1);
    s.pushText('Hi.');
    expect((sockets.opened[0]?.jsonSent()[0] as Sent).type).toBe('Speak');
    // Another voice needs its own connection.
    synth.warm();
    synth.stream({ voice: 'v-2', format: PCM48K });
    expect(sockets.opened.at(-1)?.url).toContain('model=v-2');
  });

  it('the talk page gets a WAV file from it', async () => {
    const { synth, sockets } = make();
    const speech = speechFromSynth(synth, 'v-1', fakeBudget(), 1, 'wav');
    const p = speech.speak('Hello there.', 'talk');
    await settle();
    const sock = sockets.opened[0];
    expect(sock?.url).toContain('sample_rate=24000');
    sock?.open();
    sock?.binary([1, 2, 3, 4]);
    sock?.json({ type: 'Flushed', sequence_id: 0 });
    const r = await p;
    expect(r.ok && r.value.mediaType).toBe('audio/wav');
    const audio = r.ok ? r.value.audio : new Uint8Array();
    expect(new TextDecoder().decode(audio.slice(0, 4))).toBe('RIFF');
    expect(audio.length).toBe(44 + 4);
  });
});
