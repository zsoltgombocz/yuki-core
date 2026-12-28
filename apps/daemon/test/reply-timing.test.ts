import { describe, expect, it } from 'vitest';
import { createFakeClock } from '@yuki/kernel';
import { createReplyTiming } from '../src/reply-timing.js';

describe('reply timing', () => {
  it('measures each stage once, from the end of the speech, with the injected clock', () => {
    const clock = createFakeClock('2026-12-11T13:00:00.000Z');
    const start = clock.nowMs();
    clock.advance(40);
    const t = createReplyTiming({ clock, startMs: start });
    t.mark('received');
    clock.advance(200);
    t.mark('context_built');
    t.preActStarted();
    clock.advance(500);
    t.mark('pre_act');
    clock.advance(600);
    t.mark('first_token');
    t.mark('first_token'); // a later token changes nothing
    clock.advance(300);
    t.mark('first_clause');
    clock.advance(250);
    t.mark('first_audio');
    clock.advance(2000);
    t.mark('finished');
    expect(t.fields()).toEqual({
      received_ms: 40,
      context_ms: 240,
      pre_act_ms: 740,
      first_token_ms: 1340,
      first_clause_ms: 1640,
      first_audio_ms: 1890,
      finished_ms: 3890,
    });
    expect(t.offsets().first_audio).toBe(1890);
  });

  it('says whether the thinking step was skipped or never ended', () => {
    const clock = createFakeClock();
    const skipped = createReplyTiming({ clock, startMs: clock.nowMs() });
    skipped.mark('received');
    expect(skipped.fields()).toEqual({ received_ms: 0, pre_act: 'skipped' });
    const open = createReplyTiming({ clock, startMs: clock.nowMs() });
    open.preActStarted();
    expect(open.fields()).toEqual({ pre_act: 'unfinished' });
  });

  it('a start in the future (a skewed clock) never gives a negative offset', () => {
    const clock = createFakeClock();
    const t = createReplyTiming({ clock, startMs: clock.nowMs() + 1000 });
    t.mark('received');
    expect(t.fields().received_ms).toBe(0);
  });
});
