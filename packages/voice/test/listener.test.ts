import { describe, expect, it } from 'vitest';
import { createFakeClock, createIdGenerator, createNullLogger, ok } from '@yuki/kernel';
import { createEventFactory, yukiEventSchema } from '@yuki/events';
import { PUBLIC } from '@yuki/memory';
import { perceptOf, policyFor } from '@yuki/orchestrator';
import { createVoiceListener } from '../src/listener.js';
import type { Transcriber } from '../src/types.js';

type StartOpts = Parameters<Transcriber['start']>[0];

describe('voice listener', () => {
  it('a finished turn becomes one speech percept with the voice policy; speech start interrupts her', () => {
    const clock = createFakeClock();
    const events = createEventFactory({
      clock,
      ids: createIdGenerator({ clock }),
      timezone: 'Europe/Budapest',
    });
    const published: unknown[] = [];
    const bus = {
      publish: (input: unknown) => {
        const e = yukiEventSchema.parse(input);
        published.push(e);
        return ok(e);
      },
    };
    let started: StartOpts | undefined;
    const transcriber: Transcriber = {
      start(opts) {
        started = opts;
        return { push: () => undefined, end: () => Promise.resolve(), abort: () => undefined };
      },
    };
    const interrupted: string[] = [];
    const prepared: string[] = [];
    const listener = createVoiceListener({
      transcriber,
      bus,
      events,
      logger: createNullLogger(),
      language: 'en',
      interrupt: (lane) => interrupted.push(lane),
      onSpeechStart: (lane, who) => prepared.push(`${lane} ${who.personId}`),
    });
    listener.listen({
      lane: 'discord:voice:1:2',
      speaker: { personId: 'discord:7', name: 'Morgan' },
      format: { encoding: 'opus', sampleRate: 48_000, channels: 2 },
      visibility: PUBLIC,
    });
    expect(started?.language).toBe('en');
    started?.onPartial?.('h');
    expect(interrupted).toEqual([]);
    started?.onPartial?.('hey');
    started?.onPartial?.('hey there');
    // Once per turn.
    expect(interrupted).toEqual(['discord:voice:1:2']);
    expect(prepared).toEqual(['discord:voice:1:2 discord:7']);
    started?.onFinal({ text: 'Hey there,', startMs: 0, endMs: 900 });
    started?.onFinal({ text: 'what are you up to?', startMs: 900, endMs: 2000 });
    expect(published).toHaveLength(0);
    started?.onEndOfTurn?.();
    expect(published).toHaveLength(1);
    const event = yukiEventSchema.parse(published[0]);
    const p = perceptOf(event);
    expect(p).toMatchObject({
      source: 'voice',
      modality: 'speech',
      latencyClass: 'realtime',
      lane: 'discord:voice:1:2',
      personId: 'discord:7',
      identity: 'platform',
      text: 'Hey there, what are you up to?',
    });
    expect(policyFor({ aggregation_window_ms: 4000, sources: {} }, 'voice')).toEqual({
      aggregationWindowMs: 0,
      ratePerMinute: null,
      guardProfile: 'per_clause',
      contextProfile: 'lean',
      stream: true,
    });
    // The next turn interrupts again.
    started?.onPartial?.('wait');
    expect(interrupted).toHaveLength(2);
    // An empty turn publishes nothing.
    started?.onEndOfTurn?.();
    expect(published).toHaveLength(1);
  });
});
