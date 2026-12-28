import { describe, expect, it } from 'vitest';
import { createFakeClock, createNullLogger, ok } from '@yuki/kernel';
import type { Config } from '@yuki/kernel';
import { configSchema } from '@yuki/kernel';
import type { SpeechSynthesizer, SpeechTranscriber } from '@yuki/llm';
import { createVoiceMeter } from '../src/meter.js';
import { createDeepgramTranscriber } from '../src/stt-deepgram.js';
import { createDashscopeSynth } from '../src/tts-dashscope.js';
import { createRequestTranscriber } from '../src/stt-openrouter.js';
import { createRequestSynth } from '../src/tts-openrouter.js';
import { selectVoiceProviders } from '../src/select.js';
import { fakeBudget, fakeCalls, fakeSockets } from './helpers.js';

const PCM16K = { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 } as const;

const deepgram = (over: Partial<Parameters<typeof createDeepgramTranscriber>[0]> = {}) => {
  const sockets = fakeSockets();
  const calls = fakeCalls();
  const budget = fakeBudget();
  const clock = createFakeClock();
  const t = createDeepgramTranscriber({
    calls,
    budget,
    clock,
    logger: createNullLogger(),
    socket: sockets.factory,
    apiKey: 'dg-key',
    url: 'wss://api.deepgram.com/v2/listen',
    model: 'flux-general-en',
    eotThreshold: 0.7,
    eotTimeoutMs: 5000,
    usdPerMinute: 0.6,
    ...over,
  });
  return { t, sockets, calls, budget, clock };
};

describe('deepgram flux transcriber', () => {
  it('streams audio, hears words, and gives the final transcript at the end of a turn', async () => {
    const { t, sockets, calls } = deepgram();
    const partials: string[] = [];
    const finals: { text: string; startMs: number; endMs: number }[] = [];
    let turns = 0;
    const s = t.start({
      format: PCM16K,
      onPartial: (x) => partials.push(x),
      onFinal: (x) => finals.push(x),
      onEndOfTurn: () => turns++,
    });
    const sock = sockets.opened[0];
    expect(sock?.url).toContain('model=flux-general-en');
    expect(sock?.url).toContain('encoding=linear16');
    expect(sock?.url).toContain('sample_rate=16000');
    expect(sock?.url).not.toContain('dg-key');
    expect(sock?.headers).toEqual({ authorization: 'Token dg-key' });
    // Audio before the socket opens waits, then goes in order.
    s.push(new Uint8Array(3200));
    sock?.open();
    s.push(new Uint8Array(3200));
    expect(sock?.sent).toHaveLength(2);
    sock?.json({ type: 'TurnInfo', event: 'StartOfTurn', transcript: 'hey' });
    sock?.json({ type: 'TurnInfo', event: 'Update', transcript: 'hey Yuki' });
    sock?.json({
      type: 'TurnInfo',
      event: 'EndOfTurn',
      transcript: 'Hey Yuki, are you there?',
      audio_window_start: 0.08,
      audio_window_end: 1.9,
    });
    expect(partials).toEqual(['hey', 'hey Yuki']);
    expect(finals).toEqual([{ text: 'Hey Yuki, are you there?', startMs: 80, endMs: 1900 }]);
    expect(turns).toBe(1);
    // The turn's audio (0.2 s) is recorded with its cost.
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0]).toMatchObject({ role: 'stt', model: 'deepgram/flux-general-en' });
    expect(calls.rows[0]?.costUsd).toBeCloseTo(0.2 * 0.01, 6);
    const ended = s.end();
    expect(sock?.jsonSent().at(-1)).toEqual({ type: 'CloseStream' });
    sock?.emit('close', { code: 1000, reason: '' });
    await ended;
  });

  it('after CloseStream the last update counts as the final words', async () => {
    const { t, sockets } = deepgram();
    const finals: string[] = [];
    let turns = 0;
    const s = t.start({
      format: PCM16K,
      onFinal: (x) => finals.push(x.text),
      onEndOfTurn: () => turns++,
    });
    sockets.opened[0]?.open();
    sockets.opened[0]?.json({ type: 'TurnInfo', event: 'Update', transcript: 'see you' });
    const ended = s.end();
    sockets.opened[0]?.emit('close', { code: 1000, reason: '' });
    await ended;
    expect(finals).toEqual(['see you']);
    expect(turns).toBe(1);
  });

  it('a socket the server closes ends the session: words so far handed on, audio recorded, closed() says so', () => {
    const { t, sockets, calls } = deepgram();
    const finals: string[] = [];
    let turns = 0;
    const s = t.start({
      format: PCM16K,
      onFinal: (x) => finals.push(x.text),
      onEndOfTurn: () => turns++,
    });
    const sock = sockets.opened[0];
    sock?.open();
    s.push(new Uint8Array(3200));
    sock?.json({ type: 'TurnInfo', event: 'Update', transcript: 'are you still' });
    expect(s.closed?.()).toBe(false);
    sock?.emit('close', { code: 1011, reason: 'idle' });
    expect(finals).toEqual(['are you still']);
    expect(turns).toBe(1);
    expect(s.closed?.()).toBe(true);
    expect(calls.rows).toHaveLength(1);
    // Audio pushed now is not queued or charged on a dead socket.
    s.push(new Uint8Array(3200));
    expect(sock?.sent).toHaveLength(1);
  });

  it('the live meter stops the session at its cap, and the audio heard is recorded', () => {
    const clock = createFakeClock();
    const budget = fakeBudget();
    const meter = createVoiceMeter({ capUsd: 0.001, budget, clock });
    const { t, sockets, calls } = deepgram({ meter, clock, budget });
    const s = t.start({ format: PCM16K, onFinal: () => undefined });
    const sock = sockets.opened[0];
    sock?.open();
    // 0.05 s of 16 kHz PCM costs 0.0005 at 0.6 USD a minute: the second chunk reaches the cap.
    s.push(new Uint8Array(1600));
    expect(meter.stopped()).toBeNull();
    s.push(new Uint8Array(1600));
    expect(meter.stopped()).toBe('session_cap');
    expect(sock?.closedByClient).toBe(true);
    s.push(new Uint8Array(1600));
    expect(sock?.sent).toHaveLength(1);
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0]?.costUsd).toBeCloseTo(0.001, 6);
    // A new session is refused until the meter is reset (a new call).
    t.start({ format: PCM16K, onFinal: () => undefined });
    expect(sockets.opened).toHaveLength(1);
    meter.reset();
    t.start({ format: PCM16K, onFinal: () => undefined });
    expect(sockets.opened).toHaveLength(2);
  });

  it('a listener of the meter hears the stop of every call, not only the first (she leaves each time)', () => {
    const clock = createFakeClock();
    const meter = createVoiceMeter({ capUsd: 0.01, budget: fakeBudget(), clock });
    const stops: string[] = [];
    meter.onStop((why) => stops.push(why));
    expect(meter.charge(0.02)).toBe(false);
    expect(stops).toEqual(['session_cap']);
    meter.reset();
    expect(meter.charge(0.005)).toBe(true);
    expect(meter.charge(0.01)).toBe(false);
    expect(stops).toEqual(['session_cap', 'session_cap']);
  });

  it('the meter stops when the day’s budget runs out mid-session', () => {
    const clock = createFakeClock();
    const budget = fakeBudget(4.9995, 5);
    const meter = createVoiceMeter({ capUsd: null, budget, clock });
    const { t, sockets } = deepgram({ meter, clock, budget });
    const s = t.start({ format: PCM16K, onFinal: () => undefined });
    sockets.opened[0]?.open();
    s.push(new Uint8Array(1600));
    expect(meter.stopped()).toBe('budget');
  });

  it('refuses to start when the budget is spent', () => {
    const { t, sockets, budget } = deepgram();
    budget.state.spentUsd = 5;
    t.start({ format: PCM16K, onFinal: () => undefined });
    expect(sockets.opened).toHaveLength(0);
  });
});

describe('dashscope realtime synthesizer', () => {
  const make = () => {
    const sockets = fakeSockets();
    const calls = fakeCalls();
    const synth = createDashscopeSynth({
      calls,
      budget: fakeBudget(),
      clock: createFakeClock(),
      logger: createNullLogger(),
      socket: sockets.factory,
      apiKey: 'ds-key',
      url: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
      model: 'qwen-audio-3.1-tts-flash',
      usdPerMillionInput: 0.23,
      usdPerMillionOutput: 1.87,
      usdPer1kChars: 0.015,
    });
    return { synth, sockets, calls };
  };

  it('runs a duplex task: clauses as continue-task, audio as it comes, usage recorded', async () => {
    const { synth, sockets, calls } = make();
    const s = synth.stream({
      voice: 'longanhuan_v3.1',
      format: { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 },
      style: 'warm, a little teasing',
    });
    const sock = sockets.opened[0];
    expect(sock?.headers.authorization).toBe('Bearer ds-key');
    s.pushText('Hi there. ');
    sock?.open();
    const run = sock?.jsonSent()[0] as {
      header: Record<string, string>;
      payload: { parameters: Record<string, unknown> };
    };
    expect(run.header.action).toBe('run-task');
    expect(run.header.streaming).toBe('duplex');
    expect(run.payload.parameters).toMatchObject({
      voice: 'longanhuan_v3.1',
      format: 'pcm',
      sample_rate: 48_000,
      instruction: 'warm, a little teasing',
    });
    // Text waits for task-started.
    expect(sock?.jsonSent()).toHaveLength(1);
    const taskId = run.header.task_id;
    sock?.json({ header: { event: 'task-started', task_id: taskId } });
    s.pushText('How was it?');
    s.end();
    const sent = sock?.jsonSent() as {
      header: Record<string, string>;
      payload: { input: { text?: string } };
    }[];
    expect(sent.map((m) => m.header.action)).toEqual([
      'run-task',
      'continue-task',
      'continue-task',
      'finish-task',
    ]);
    expect(sent.every((m) => m.header.task_id === taskId)).toBe(true);
    expect(sent[1]?.payload.input.text).toBe('Hi there. ');
    sock?.binary([1, 2]);
    sock?.binary([3]);
    sock?.json({
      header: { event: 'task-finished', task_id: taskId },
      payload: { usage: { characters: 21, input_tokens: 10, output_tokens: 1000 } },
    });
    const got: number[][] = [];
    for await (const c of s.audio) got.push([...c]);
    expect(got).toEqual([[1, 2], [3]]);
    expect(calls.rows).toHaveLength(1);
    expect(calls.rows[0]).toMatchObject({
      role: 'tts',
      outcome: 'ok',
      inputTokens: 10,
      outputTokens: 1000,
    });
    expect(calls.rows[0]?.costUsd).toBeCloseTo((10 * 0.23 + 1000 * 1.87) / 1e6, 9);
  });

  it('a connection opened ahead is used by the next reply', () => {
    const { synth, sockets } = make();
    synth.warm();
    synth.warm();
    expect(sockets.opened).toHaveLength(1);
    sockets.opened[0]?.open();
    synth.stream({ voice: 'v', format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 } });
    expect(sockets.opened).toHaveLength(1);
    // Already open: the task starts at once.
    expect(sockets.opened[0]?.jsonSent()).toHaveLength(1);
  });

  it('a failed task ends the audio in an error (not a clean end), and the failure is recorded', async () => {
    const { synth, sockets, calls } = make();
    const s = synth.stream({
      voice: 'v',
      format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
    });
    const sock = sockets.opened[0];
    sock?.open();
    sock?.json({ header: { event: 'task-started' } });
    s.pushText('First clause. ');
    sock?.binary([1]);
    sock?.json({ header: { event: 'task-failed', error_code: 'InternalError' } });
    const got: number[][] = [];
    await expect(
      (async () => {
        for await (const c of s.audio) got.push([...c]);
      })(),
    ).rejects.toThrow('ended early');
    expect(got).toEqual([[1]]);
    expect(calls.rows[0]).toMatchObject({ outcome: 'error', error: 'InternalError' });
  });

  it('a reply cut while the socket is still connecting closes it (never left open)', () => {
    const { synth, sockets } = make();
    const ac = new AbortController();
    synth.stream({
      voice: 'v',
      format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
      signal: ac.signal,
    });
    ac.abort();
    expect(sockets.opened[0]?.closedByClient).toBe(true);
  });

  it('an abort ends the audio, closes the socket and records the characters sent', async () => {
    const { synth, sockets, calls } = make();
    const ac = new AbortController();
    const s = synth.stream({
      voice: 'v',
      format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
      signal: ac.signal,
    });
    const sock = sockets.opened[0];
    sock?.open();
    sock?.json({ header: { event: 'task-started' } });
    s.pushText('A long sentence.');
    ac.abort();
    const got: Uint8Array[] = [];
    for await (const c of s.audio) got.push(c);
    expect(got).toHaveLength(0);
    expect(sock?.closedByClient).toBe(true);
    expect(calls.rows[0]).toMatchObject({ outcome: 'interrupted', inputTokens: 16 });
  });
});

describe('request providers behind the streaming interfaces', () => {
  it('speaks each clause as one request, in clause order', async () => {
    const asked: string[] = [];
    const resolvers: (() => void)[] = [];
    const synthesizer: SpeechSynthesizer = {
      speak: (text) =>
        new Promise((resolve) => {
          asked.push(text);
          resolvers.push(() => {
            resolve(ok({ audio: new TextEncoder().encode(text), mediaType: 'audio/mpeg' }));
          });
        }),
    };
    const synth = createRequestSynth({
      budget: fakeBudget(),
      synthesizer,
      logger: createNullLogger(),
      usdPer1kChars: 0.03,
    });
    const s = synth.stream({
      voice: 'v',
      format: { encoding: 'mp3', sampleRate: 24_000, channels: 1 },
    });
    s.pushText('One. ');
    s.pushText('Two.');
    s.end();
    expect(asked).toEqual(['One.', 'Two.']);
    // The second answers first; the audio still comes in clause order.
    resolvers[1]?.();
    resolvers[0]?.();
    const got: string[] = [];
    for await (const c of s.audio) got.push(new TextDecoder().decode(c));
    expect(got).toEqual(['One.', 'Two.']);
  });

  it('transcribes the collected PCM as WAV at the end, then ends the turn', async () => {
    let format = '';
    let bytes = 0;
    const transcriber: SpeechTranscriber = {
      transcribe: (audio, f) => {
        format = f;
        bytes = audio.length;
        return Promise.resolve(ok({ text: 'hello' }));
      },
    };
    const t = createRequestTranscriber({
      budget: fakeBudget(),
      transcriber,
      logger: createNullLogger(),
      usdPerMinute: 0.006,
    });
    const finals: string[] = [];
    let turns = 0;
    const s = t.start({
      format: PCM16K,
      onFinal: (x) => finals.push(x.text),
      onEndOfTurn: () => turns++,
    });
    s.push(new Uint8Array(32_000));
    await s.end();
    expect(format).toBe('wav');
    expect(bytes).toBe(32_044);
    expect(finals).toEqual(['hello']);
    expect(turns).toBe(1);
  });
});

describe('provider selection', () => {
  const voiceConfig = (over: Record<string, unknown>): Config['voice'] =>
    configSchema.shape.voice.parse(over);
  const stubs = {
    synthesizer: { speak: () => Promise.reject(new Error('unused')) } as SpeechSynthesizer,
    transcriber: { transcribe: () => Promise.reject(new Error('unused')) } as SpeechTranscriber,
  };
  const base = {
    calls: fakeCalls(),
    budget: fakeBudget(),
    clock: createFakeClock(),
    logger: createNullLogger(),
  };

  it('defaults to the LLM provider: nothing changes without vendor keys', () => {
    const v = voiceConfig({ tts: { enabled: true }, stt: { enabled: true } });
    const p = selectVoiceProviders({ ...base, voice: v, keys: {}, openrouter: stubs });
    expect(p).toMatchObject({ tts: 'openrouter', stt: 'openrouter' });
    expect(p.format.encoding).toBe('mp3');
  });

  it('uses the streaming vendors when chosen and their keys are set', () => {
    const v = voiceConfig({
      tts: { enabled: true, provider: 'dashscope' },
      stt: { enabled: true, provider: 'deepgram' },
    });
    const p = selectVoiceProviders({
      ...base,
      voice: v,
      keys: { dashscope: 'a', deepgram: 'b' },
      openrouter: stubs,
    });
    expect(p).toMatchObject({ tts: 'dashscope', stt: 'deepgram', voice: 'longanhuan_v3.1' });
    expect(p.format).toEqual({ encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 });
  });

  it('deepgram speaks too, with the listening key, in mono PCM at the output rate', () => {
    const v = voiceConfig({
      tts: { enabled: true, provider: 'deepgram', deepgram: { voice: 'aura-2-luna-en' } },
      stt: { enabled: true, provider: 'deepgram' },
      output: { encoding: 'opus', sample_rate: 44_100, channels: 2 },
    });
    const p = selectVoiceProviders({
      ...base,
      voice: v,
      keys: { deepgram: 'b' },
      openrouter: stubs,
    });
    expect(p).toMatchObject({ tts: 'deepgram', stt: 'deepgram', voice: 'aura-2-luna-en' });
    expect(p.format).toEqual({ encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 });
    const none = selectVoiceProviders({
      ...base,
      voice: voiceConfig({ tts: { enabled: true, provider: 'deepgram' } }),
      keys: {},
      openrouter: stubs,
    });
    expect(none.tts).toBe('openrouter');
  });

  it('falls back to the LLM provider when a vendor key is missing', () => {
    const v = voiceConfig({
      tts: { enabled: true, provider: 'dashscope' },
      stt: { enabled: true, provider: 'deepgram' },
    });
    const p = selectVoiceProviders({
      ...base,
      voice: v,
      keys: { deepgram: '' },
      openrouter: stubs,
    });
    expect(p).toMatchObject({ tts: 'openrouter', stt: 'openrouter' });
  });

  it('is off when voice is off or no fallback exists', () => {
    const p = selectVoiceProviders({
      ...base,
      voice: voiceConfig({ stt: { enabled: true, provider: 'deepgram' } }),
      keys: {},
      openrouter: {},
    });
    expect(p).toMatchObject({ tts: 'off', stt: 'off' });
    expect(p.synth).toBeUndefined();
  });
});
