import { describe, expect, it } from 'vitest';
import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { createEchoGuard } from '../src/echo.js';
import { createVoiceListener } from '../src/listener.js';
import type { Transcriber } from '../src/types.js';

const LANE = 'discord:voice:1:2';

describe('her echo', () => {
  it('words that are mostly what she just said are her echo; theirs are not; it fades', () => {
    const clock = createFakeClock();
    const echo = createEchoGuard({ clock });
    expect(echo.isEcho(LANE, 'loud and clear')).toBe(false);
    echo.note(LANE, 'Loud and clear. Sorry, I was just enjoying the silence.');
    expect(echo.isEcho(LANE, 'loud and clear sorry')).toBe(true);
    expect(echo.isEcho(LANE, 'wait, stop for a second')).toBe(false);
    expect(echo.isEcho('discord:voice:1:3', 'loud and clear')).toBe(false);
    clock.advance(21_000);
    expect(echo.isEcho(LANE, 'loud and clear')).toBe(false);
  });

  it('the listener neither stops her nor makes a message from her own echo', () => {
    const clock = createFakeClock();
    const echo = createEchoGuard({ clock });
    echo.note(LANE, 'what do you call a fake noodle? an impasta.');
    let cb: Parameters<Transcriber['start']>[0] | undefined;
    const transcriber: Transcriber = {
      start(o) {
        cb = o;
        return { push: () => undefined, end: () => Promise.resolve(), abort: () => undefined };
      },
    };
    const interrupts: string[] = [];
    const published: string[] = [];
    const listener = createVoiceListener({
      transcriber,
      bus: {
        publish: (e: unknown) => {
          const text = (e as { text?: unknown }).text;
          published.push(typeof text === 'string' ? text : '');
          return { ok: true, value: e } as never;
        },
      },
      events: { make: (e: unknown) => e } as never,
      logger: createNullLogger(),
      interrupt: (lane) => interrupts.push(lane),
      echo,
    });
    listener.listen({
      lane: LANE,
      speaker: { personId: 'discord:1', name: 'Morgan' },
      format: { encoding: 'pcm_s16le', sampleRate: 16_000, channels: 1 },
      visibility: { kind: 'public' },
    });
    cb?.onPartial?.('a fake noodle');
    cb?.onFinal({ text: 'what do you call a fake noodle', startMs: 0, endMs: 1 });
    cb?.onEndOfTurn?.();
    expect(interrupts).toEqual([]);
    expect(published).toEqual([]);
    cb?.onPartial?.('hold on');
    cb?.onFinal({ text: 'hold on, that was bad', startMs: 2, endMs: 3 });
    cb?.onEndOfTurn?.();
    expect(interrupts).toEqual([LANE]);
    expect(published).toEqual(['hold on, that was bad']);
  });
});
