import { createFakeClock, createNullLogger } from '@yuki/kernel';
import type { LlmCallInput } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createSpeechSynthesizer, createSpeechTranscriber, speechParts } from '../src/index.js';

type Seen = { url: string; body: Record<string, unknown> };

function base(reply: () => Response, spent = 0) {
  const calls: LlmCallInput[] = [];
  const seen: Seen[] = [];
  return {
    calls,
    seen,
    deps: {
      apiKey: 'k',
      baseUrl: 'https://llm.example/api/v1/',
      calls: { record: (c: LlmCallInput) => (calls.push(c), 'id') },
      budget: { status: () => ({ spentUsd: spent, dailyUsd: 1 }) as never },
      clock: createFakeClock('2026-12-24T10:00:00.000Z'),
      logger: createNullLogger(),
      fetch: (url: string | URL | Request, init?: RequestInit) => {
        seen.push({
          url: url instanceof Request ? url.url : url.toString(),
          body: JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
            string,
            unknown
          >,
        });
        return Promise.resolve(reply());
      },
    },
  };
}

const synth = (reply: () => Response, spent = 0) => {
  const b = base(reply, spent);
  return {
    ...b,
    tts: createSpeechSynthesizer({
      ...b.deps,
      model: 'qwen/qwen-audio-3.1-tts-flash',
      voice: 'Luna_v3.1',
      speed: 1,
      usdPer1kChars: 0.05,
    }),
  };
};

describe('text to speech', () => {
  it('asks /audio/speech for mp3 with the configured voice and records the estimated cost', async () => {
    const s = synth(
      () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } }),
    );
    const r = await s.tts.speak('hello there', 'talk_speech');
    expect(r.ok && [...r.value.audio]).toEqual([1, 2, 3]);
    expect(r.ok && r.value.mediaType).toBe('audio/mpeg');
    expect(s.seen).toEqual([
      {
        url: 'https://llm.example/api/v1/audio/speech',
        body: {
          model: 'qwen/qwen-audio-3.1-tts-flash',
          input: 'hello there',
          voice: 'Luna_v3.1',
          response_format: 'mp3',
          speed: 1,
        },
      },
    ]);
    expect(s.calls).toMatchObject([
      { role: 'tts', purpose: 'talk_speech', inputTokens: 11, outcome: 'ok' },
    ]);
    expect(s.calls[0]?.costUsd).toBeCloseTo(0.00055);
  });

  it('sends the style line of this piece when there is one', async () => {
    const s = synth(
      () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'audio/mpeg' } }),
    );
    await s.tts.speak('hi', 'talk_speech', { instructions: 'Teasing and smug.' });
    expect(s.seen[0]?.body.instructions).toBe('Teasing and smug.');
  });

  it('refuses once the day is spent, without calling', async () => {
    const s = synth(() => new Response('x'), 1);
    const r = await s.tts.speak('hi', 'talk_speech');
    expect(!r.ok && r.error.code).toBe('budget_exceeded');
    expect(s.seen).toHaveLength(0);
  });

  it('an answer that is not audio is an error, recorded at no cost', async () => {
    const s = synth(
      () =>
        new Response(JSON.stringify({ error: 'x' }), {
          headers: { 'content-type': 'application/json' },
        }),
    );
    const r = await s.tts.speak('hi', 'talk_speech');
    expect(!r.ok && r.error.code).toBe('invalid_response');
    expect(s.calls).toMatchObject([{ role: 'tts', outcome: 'invalid_response', costUsd: 0 }]);
  });
});

describe('speech to text', () => {
  const stt = (reply: () => Response) => {
    const b = base(reply);
    return {
      ...b,
      stt: createSpeechTranscriber({
        ...b.deps,
        model: 'openai/whisper-large-v3-turbo',
        language: 'en',
        usdPerMinute: 0.006,
      }),
    };
  };

  it('sends the audio as base64 and records the cost the response reports', async () => {
    const s = stt(
      () =>
        new Response(
          JSON.stringify({ text: ' good morning ', usage: { seconds: 3, cost: 0.0001 } }),
        ),
    );
    const r = await s.stt.transcribe(new Uint8Array([104, 105]), 'webm', 'talk_transcribe');
    expect(r).toEqual({ ok: true, value: { text: 'good morning' } });
    expect(s.seen[0]?.url).toBe('https://llm.example/api/v1/audio/transcriptions');
    expect(s.seen[0]?.body).toEqual({
      model: 'openai/whisper-large-v3-turbo',
      input_audio: { data: 'aGk=', format: 'webm' },
      language: 'en',
    });
    expect(s.calls).toMatchObject([{ role: 'stt', outcome: 'ok', costUsd: 0.0001 }]);
  });

  it('without a reported cost, the seconds at the per-minute price', async () => {
    const s = stt(() => new Response(JSON.stringify({ text: 'hi', usage: { seconds: 30 } })));
    await s.stt.transcribe(new Uint8Array([1]), 'webm', 'talk_transcribe');
    expect(s.calls[0]?.costUsd).toBeCloseTo(0.003);
  });

  it('an http error is an error, recorded', async () => {
    const s = stt(() => new Response('no', { status: 429 }));
    const r = await s.stt.transcribe(new Uint8Array([1]), 'webm', 'talk_transcribe');
    expect(!r.ok && r.error.code).toBe('rate_limited');
    expect(s.calls).toMatchObject([{ role: 'stt', outcome: 'error' }]);
  });
});

describe('speech parts', () => {
  it('the first sentence alone, so speech starts soon; later short sentences together', () => {
    expect(
      speechParts('two am? how very rebellious of you. go get some rest. you earned it.', 300),
    ).toEqual(['two am?', 'how very rebellious of you. go get some rest. you earned it.']);
  });

  it('emoji and kaomoji stars are not read aloud; a part with no words is dropped', () => {
    expect(speechParts('finally. 😤 ~☆', 300)).toEqual(['finally.']);
    expect(speechParts('👑', 300)).toEqual([]);
  });

  it('a stage direction between asterisks is not read aloud', () => {
    expect(
      speechParts(
        "you're really pushing it. *voice drops, sounding quiet and hollow* it's kind of funny, isn't it?",
        300,
      ),
    ).toEqual(["you're really pushing it.", "it's kind of funny, isn't it?"]);
    expect(speechParts('*sighs*', 300)).toEqual([]);
  });

  it('a long sentence is cut at a comma or a space within the limit', () => {
    const parts = speechParts(
      'this is a rather long sentence, with a comma in the middle and more words after it',
      40,
    );
    expect(parts.every((p) => p.length <= 40)).toBe(true);
    expect(parts.join(' ')).toBe(
      'this is a rather long sentence, with a comma in the middle and more words after it',
    );
  });
});
