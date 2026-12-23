import { describe, expect, it } from 'vitest';
import { createFakeClock } from '@yuki/kernel';
import {
  createStageHub,
  estimateSpeechMs,
  stageEventSchema,
  type StageEvent,
} from '../src/index.js';

const LANE = 'web:talk:discord:1';
const OTHER = 'discord:dm:2';

function setup(opts: { quiet?: boolean } = {}) {
  const clock = createFakeClock('2026-12-23T12:00:00.000Z');
  const state = { quiet: opts.quiet ?? false };
  const hub = createStageHub({
    clock,
    quietHours: () => state.quiet,
    sleepEnabled: () => true,
    settleMs: 1000,
    ambientPollMs: 60_000,
  });
  const seen: StageEvent[] = [];
  const stop = hub.subscribe(LANE, (e) => seen.push(e));
  return { clock, hub, seen, stop, state };
}

const signals = (seen: StageEvent[]) => seen.map((e) => e.signal);

describe('stage hub', () => {
  it('follows a conversation: listening, thinking, reading, speaking, settling, idle', () => {
    const { clock, hub, seen } = setup();
    hub.input(LANE, { type: 'turn' });
    hub.input(LANE, { type: 'run_started' });
    hub.input(LANE, { type: 'tool', name: 'memory_search' });
    hub.input(LANE, { type: 'tool', name: 'web_search' });
    hub.input(LANE, {
      type: 'reply',
      utteranceId: 'R1',
      text: 'oh you again',
      mood: 'teasing',
      expression: '( ˘ ³˘)',
    });
    hub.input(LANE, { type: 'run_finished' });
    expect(signals(seen)).toEqual([
      { t: 'state', state: 'idle' },
      { t: 'state', state: 'listening' },
      { t: 'state', state: 'thinking' },
      { t: 'state', state: 'thinking', activity: 'reading' },
      { t: 'mood', mood: 'teasing', intensity: 0.8, expression: '( ˘ ³˘)' },
      { t: 'state', state: 'speaking' },
      { t: 'speech_start', utteranceId: 'R1', durationMs: 1500, audio: 'text' },
    ]);
    clock.advance(1500);
    expect(signals(seen).slice(-2)).toEqual([
      { t: 'speech_end', utteranceId: 'R1' },
      { t: 'state', state: 'settling' },
    ]);
    clock.advance(1000);
    expect(signals(seen).at(-1)).toEqual({ t: 'state', state: 'idle' });
    for (const e of seen) expect(stageEventSchema.safeParse(e).success).toBe(true);
    expect(seen.map((e) => e.seq)).toEqual([...seen.keys()].map((i) => seen[0]!.seq + i));
  });

  it('settles when a run ends without a reply, and ignores an unknown mood', () => {
    const { clock, hub, seen } = setup();
    hub.input(LANE, { type: 'run_started' });
    hub.input(LANE, { type: 'run_finished' });
    clock.advance(1000);
    expect(signals(seen).map((s) => (s.t === 'state' ? s.state : s.t))).toEqual([
      'idle',
      'thinking',
      'settling',
      'idle',
    ]);
    hub.input(LANE, { type: 'reply', utteranceId: 'R2', text: 'x', mood: 'furious' });
    expect(signals(seen).some((s) => s.t === 'mood')).toBe(false);
  });

  it('turns to listen when a new message comes while she is speaking', () => {
    const { hub, seen } = setup();
    hub.input(LANE, { type: 'reply', utteranceId: 'R1', text: 'a long sentence '.repeat(10) });
    hub.input(LANE, { type: 'turn' });
    expect(signals(seen).slice(-2)).toEqual([
      { t: 'speech_end', utteranceId: 'R1' },
      { t: 'state', state: 'listening' },
    ]);
  });

  it('uses the audio length when there is one', () => {
    const { hub, seen } = setup();
    hub.input(LANE, { type: 'reply', utteranceId: 'R1', text: 'hi', durationMs: 4200 });
    expect(signals(seen).at(-1)).toEqual({
      t: 'speech_start',
      utteranceId: 'R1',
      durationMs: 4200,
      audio: 'tts',
    });
  });

  it('never sends another lane its signals', () => {
    const { hub, seen } = setup();
    const other: StageEvent[] = [];
    hub.subscribe(OTHER, (e) => other.push(e));
    hub.input(OTHER, { type: 'run_started' });
    hub.input(OTHER, { type: 'reply', utteranceId: 'P1', text: 'private words', mood: 'shy' });
    expect(signals(seen)).toEqual([{ t: 'state', state: 'idle' }]);
    expect(other.length).toBeGreaterThan(1);
    expect(JSON.stringify(seen)).not.toContain('P1');
  });

  it('sends a new subscriber the current state and mood first', () => {
    const { hub } = setup();
    hub.input(LANE, { type: 'reply', utteranceId: 'R1', text: 'hello there', mood: 'happy' });
    const late: StageEvent[] = [];
    hub.subscribe(LANE, (e) => late.push(e));
    expect(signals(late)).toEqual([
      { t: 'state', state: 'speaking' },
      { t: 'mood', mood: 'happy', intensity: 0.8 },
    ]);
  });

  it('sleeps in quiet hours and wakes after them, for every watcher', () => {
    const { clock, hub, seen, state } = setup({ quiet: true });
    hub.start();
    expect(signals(seen).at(-1)).toEqual({ t: 'ambient', behavior: 'sleep', active: true });
    state.quiet = false;
    clock.advance(60_000);
    expect(signals(seen).at(-1)).toEqual({ t: 'ambient', behavior: 'sleep', active: false });
    expect(hub.snapshot(LANE).ambient).toEqual([]);
    hub.stop();
  });

  it('stops sending after unsubscribe', () => {
    const { hub, seen, stop } = setup();
    stop();
    hub.input(LANE, { type: 'run_started' });
    expect(seen).toHaveLength(1);
  });

  it('estimates speech from the text length within bounds', () => {
    expect(estimateSpeechMs('hi')).toBe(1500);
    expect(estimateSpeechMs('x'.repeat(100))).toBe(6500);
    expect(estimateSpeechMs('x'.repeat(10_000))).toBe(30_000);
  });

  it('a background job reading or writing shows on every page as that kind only, for a while', async () => {
    const { clock, hub, seen } = setup();
    const other: StageEvent[] = [];
    hub.subscribe('web:talk:web:9', (e) => other.push(e));
    seen.length = 0;
    other.length = 0;
    hub.backgroundTool('web_fetch');
    hub.backgroundTool('web_search');
    hub.backgroundTool('notes_write');
    hub.backgroundTool('memory_search');
    const want = [
      { t: 'ambient', behavior: 'reading', active: true },
      { t: 'ambient', behavior: 'writing', active: true },
    ];
    expect(signals(seen)).toEqual(want);
    expect(signals(other)).toEqual(want);
    // Only the kind: no tool name, URL, query or text of any kind.
    for (const e of seen) expect(Object.keys(e.signal).sort()).toEqual(['active', 'behavior', 't']);
    expect(hub.snapshot(LANE).ambient).toEqual(['reading', 'writing']);
    // A page opened meanwhile hears it at once.
    const late: StageEvent[] = [];
    hub.subscribe('web:talk:web:10', (e) => late.push(e));
    expect(signals(late)).toContainEqual({ t: 'ambient', behavior: 'reading', active: true });
    await clock.advanceAsync(20_000);
    expect(signals(seen).slice(2)).toEqual([
      { t: 'ambient', behavior: 'reading', active: false },
      { t: 'ambient', behavior: 'writing', active: false },
    ]);
  });

  it("another conversation's tool call never makes an ambient signal or reaches a page", () => {
    const { hub, seen } = setup();
    seen.length = 0;
    hub.input(OTHER, { type: 'turn' });
    hub.input(OTHER, { type: 'run_started' });
    hub.input(OTHER, { type: 'tool', name: 'web_fetch' });
    hub.input(OTHER, { type: 'tool', name: 'notes_write' });
    expect(seen).toEqual([]);
    expect(hub.snapshot(LANE).ambient).toEqual([]);
  });

  it('a background behavior turned off in stage.yaml is not shown', () => {
    const clock = createFakeClock('2026-12-23T12:00:00.000Z');
    const hub = createStageHub({
      clock,
      quietHours: () => false,
      sleepEnabled: () => true,
      ambientEnabled: (b) => b !== 'reading',
    });
    const seen: StageEvent[] = [];
    hub.subscribe(LANE, (e) => seen.push(e));
    seen.length = 0;
    hub.backgroundTool('web_fetch');
    expect(seen).toEqual([]);
  });
});
