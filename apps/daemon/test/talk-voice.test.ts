import { createFakeClock, err, ok } from '@yuki/kernel';
import { DEFAULT_STAGE_PROFILE, DEFAULT_VOICE_STYLE } from '@yuki/persona';
import type { SpeechSynthesizer, SpeechTranscriber } from '@yuki/llm';
import type { TalkStreamEvent } from '@yuki/observability';
import { describe, expect, it } from 'vitest';
import { createTalkApi } from '../src/talk-api.js';
import type { TalkFront, TalkStreamEvent as FrontEvent } from '../src/talk.js';

const MORGAN = { sessionId: 'S1', personId: 'discord:1000000000000000001', personName: 'Morgan' };
const TAYLOR = { sessionId: 'S2', personId: 'discord:1000000000000000002', personName: 'Taylor' };
const REPLY = 'two am? how very rebellious of you. go get some rest.';

function setup(opts: { spent?: boolean } = {}) {
  const clock = createFakeClock('2026-12-24T10:00:00.000Z');
  const spoken: string[] = [];
  const heard: number[] = [];
  let watcher: ((e: FrontEvent) => void) | undefined;
  const front: TalkFront = {
    laneOf: (p) => `web:talk:${p}`,
    send: () => ok({ eventId: 'E1' }),
    history: () => [
      { id: 'M1', role: 'person', text: 'I fell asleep at 2am', time: '2026-12-24T09:59:00.000Z' },
      { id: 'M2', role: 'yuki', text: REPLY, time: '2026-12-24T10:00:00.000Z' },
    ],
    // Morgan's page holds her reply R1; nobody else's does.
    utterance: (personId, id) =>
      personId === MORGAN.personId && (id === 'R1' || id === 'M2')
        ? { text: REPLY, mood: 'teasing' }
        : undefined,
    subscribe: (_p, l) => {
      watcher = l;
      return () => undefined;
    },
    sink: () => {
      throw new Error('not used');
    },
    delta: () => undefined,
    retract: () => undefined,
    forget: () => undefined,
  };
  const styles: (string | null | undefined)[] = [];
  const synthesizer: SpeechSynthesizer = {
    speak: (text, _purpose, o) => {
      spoken.push(text);
      styles.push(o?.instructions);
      return Promise.resolve(
        opts.spent
          ? err({ code: 'budget_exceeded', message: 'spent', retryable: false })
          : ok({ audio: new Uint8Array([1]), mediaType: 'audio/mpeg' }),
      );
    },
  };
  const transcriber: SpeechTranscriber = {
    transcribe: (audio) => {
      heard.push(audio.length);
      return Promise.resolve(ok({ text: 'hello' }));
    },
  };
  const api = createTalkApi({
    talk: front,
    // Her voice is for the accounts on the list.
    discordLogin: ['1000000000000000001', '1000000000000000002'],
    discordWhoAmI: () => Promise.resolve(err({ code: 'unavailable', message: 'x' })),
    access: {} as never,
    applicants: { get: () => undefined } as never,
    personData: {} as never,
    freeMessagesPerDay: 20,
    timezone: 'Europe/Budapest',
    persons: { ensure: () => ({}) as never },
    clock,
    historyLimit: 50,
    stageProfile: () => ({ ...DEFAULT_STAGE_PROFILE, source: 'default' }),
    speech: {
      synthesizer,
      maxPartChars: 300,
      style: () => ({ ...DEFAULT_VOICE_STYLE, base: 'Soft-spoken.' }),
    },
    transcription: { transcriber, maxSeconds: 10, perMinute: 2 },
  });
  return { api, spoken, heard, styles, emit: (e: FrontEvent) => watcher?.(e) };
}

describe('her voice on the talk page', () => {
  it('her replies carry their spoken parts, in history and live; the person’s own do not', () => {
    const s = setup();
    expect(s.api.history(MORGAN.personId).map((m) => m.speech)).toEqual([undefined, { parts: 2 }]);
    const seen: TalkStreamEvent[] = [];
    s.api.subscribe(MORGAN.personId, (e) => seen.push(e));
    s.emit({
      type: 'message',
      message: { id: 'R1', role: 'yuki', text: REPLY, time: '2026-12-24T10:00:00.000Z' },
    });
    expect(seen[0]?.type === 'message' && seen[0].message.speech).toEqual({ parts: 2 });
  });

  it('speaks a piece of her own reply on that person’s page, once for a replay', async () => {
    const s = setup();
    const a = await s.api.speech(MORGAN, 'R1', 0);
    expect(a.ok).toBe(true);
    const b = await s.api.speech(MORGAN, 'R1', 1);
    expect(b.ok).toBe(true);
    await s.api.speech(MORGAN, 'R1', 0);
    expect(s.spoken).toEqual(['two am?', 'how very rebellious of you. go get some rest.']);
    // Said in the reply's mood, over her base style.
    expect(s.styles[0]).toBe(`Soft-spoken. ${DEFAULT_VOICE_STYLE.moods.teasing}`);
  });

  it('never speaks another page’s reply, an unknown id or a part past the end', async () => {
    const s = setup();
    expect(await s.api.speech(TAYLOR, 'R1', 0)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await s.api.speech(MORGAN, 'nope', 0)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await s.api.speech(MORGAN, 'R1', 2)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(s.spoken).toEqual([]);
  });

  it('a spent budget is its own answer, and is not cached', async () => {
    const s = setup({ spent: true });
    expect(await s.api.speech(MORGAN, 'R1', 0)).toMatchObject({
      ok: false,
      error: { code: 'budget' },
    });
    await s.api.speech(MORGAN, 'R1', 0);
    expect(s.spoken).toHaveLength(2);
  });

  it('transcribes within the per-minute limit and the length limit', async () => {
    const s = setup();
    expect(await s.api.transcribe(MORGAN, new Uint8Array(1000), 'webm')).toEqual({
      ok: true,
      value: { text: 'hello' },
    });
    expect(await s.api.transcribe(MORGAN, new Uint8Array(10 * 48_000 + 1), 'webm')).toMatchObject({
      ok: false,
      error: { code: 'too_large' },
    });
    await s.api.transcribe(MORGAN, new Uint8Array(10), 'webm');
    expect(await s.api.transcribe(MORGAN, new Uint8Array(10), 'webm')).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
    });
    // Another session has its own limit.
    expect((await s.api.transcribe(TAYLOR, new Uint8Array(10), 'webm')).ok).toBe(true);
    expect(s.heard).toEqual([1000, 10, 10]);
    expect(s.api.voice()).toEqual({ tts: true, stt: true, sttMaxSeconds: 10 });
  });
});
