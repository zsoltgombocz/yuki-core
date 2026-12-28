import { describe, expect, it } from 'vitest';
import { createFakeClock, createNullLogger } from '@yuki/kernel';
import { privateTo } from '@yuki/memory';
import { createReplyChannel } from '@yuki/orchestrator';
import { createAsyncQueue } from '../src/async-queue.js';
import { createVoiceAct } from '../src/act.js';
import { createVoiceSink, type AudioPlayer } from '../src/sink.js';
import type { ReplyDelta } from '../src/types.js';
import { fakeSynth, settle } from './helpers.js';

const FORMAT = { encoding: 'pcm_s16le', sampleRate: 48_000, channels: 1 } as const;

/** A player that takes audio until it ends or is stopped. */
function recordingPlayer() {
  const played: number[][] = [];
  const play: AudioPlayer = async (_lane, audio, signal) => {
    for await (const c of audio) {
      if (signal.aborted) return;
      played.push([...c]);
    }
  };
  return { played, play };
}

describe('voice sink', () => {
  it('pushes clauses in order as they arrive and plays the first audio before the second clause exists', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { played, play } = recordingPlayer();
    const firstAudio: number[] = [];
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
      style: (mood) => (mood === 'teasing' ? 'smug' : undefined),
      onFirstAudio: (_lane, ms) => firstAudio.push(ms),
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const spoken = sink.speak(deltas, {
      lane: 'discord:voice:1',
      voice: 'v',
      signal: new AbortController().signal,
    });
    deltas.push({ type: 'mood', mood: 'teasing', intensity: 1 });
    deltas.push({ type: 'text', text: 'Oh, you came back. ' });
    await settle();
    expect(sessions).toHaveLength(1);
    const s = sessions[0];
    expect(s?.style).toBe('smug');
    expect(s?.clauses).toEqual(['Oh, you came back. ']);
    clock.advance(400);
    s?.audio.push(new Uint8Array([1]));
    await settle();
    // Her first words play while the reply is still being written.
    expect(played).toEqual([[1]]);
    expect(firstAudio).toEqual([400]);
    deltas.push({ type: 'text', text: 'I missed you. ' });
    deltas.push({ type: 'text', text: 'A little.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    expect(s?.clauses).toEqual(['Oh, you came back. ', 'I missed you. ', 'A little.']);
    expect(s?.ended).toBe(true);
    s?.audio.push(new Uint8Array([2]));
    s?.audio.close();
    const r = await spoken;
    expect(played).toEqual([[1], [2]]);
    expect(r).toEqual({
      spokenText: 'Oh, you came back. I missed you. A little.',
      interrupted: false,
    });
  });

  it('a barge-in stops synthesis and keeps only the clauses she reached', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
      charsPerSecond: 10,
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const barge = new AbortController();
    const spoken = sink.speak(deltas, { lane: 'l', voice: 'v', signal: barge.signal });
    deltas.push({ type: 'text', text: 'Hello there. ' });
    deltas.push({ type: 'text', text: 'How are you today? ' });
    deltas.push({ type: 'text', text: 'Bye.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    sessions[0]?.audio.push(new Uint8Array([1]));
    await settle();
    // One second of speech at 10 characters a second: the second clause (at 13) not reached.
    clock.advance(1000);
    barge.abort();
    const r = await spoken;
    expect(sessions[0]?.signal?.aborted).toBe(true);
    expect(r).toEqual({ spokenText: 'Hello there.', interrupted: true });
  });

  it('synthesis failing mid-reply: only what played counts as said, and the rest is not synthesized', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
      charsPerSecond: 10,
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const spoken = sink.speak(deltas, {
      lane: 'l',
      voice: 'v',
      signal: new AbortController().signal,
    });
    deltas.push({ type: 'text', text: 'Hello there. ' });
    deltas.push({ type: 'text', text: 'How are you today? ' });
    deltas.push({ type: 'text', text: 'Bye.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    sessions[0]?.audio.push(new Uint8Array([1]));
    await settle();
    clock.advance(1000);
    // The vendor gives up (task-failed, the meter, a closed socket): the audio ends in an error.
    sessions[0]?.audio.fail(new Error('voice synthesis ended early: error'));
    const r = await spoken;
    expect(sessions[0]?.signal?.aborted).toBe(true);
    expect(r).toEqual({ spokenText: 'Hello there.', interrupted: true });
  });

  it('no audio played at all (a refused or dead synthesis): nothing was said', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const spoken = sink.speak(deltas, {
      lane: 'l',
      voice: 'v',
      signal: new AbortController().signal,
    });
    deltas.push({ type: 'text', text: 'Well, ' });
    deltas.push({ type: 'text', text: 'here goes.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    sessions[0]?.audio.close();
    expect(await spoken).toEqual({ spokenText: '', interrupted: false });
  });

  it('cut off before any audio: nothing was said', async () => {
    const clock = createFakeClock();
    const { synth } = fakeSynth();
    const { play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const barge = new AbortController();
    const spoken = sink.speak(deltas, { lane: 'l', voice: 'v', signal: barge.signal });
    deltas.push({ type: 'text', text: 'Well. ' });
    await settle();
    barge.abort();
    deltas.push({ type: 'control', value: 'end' });
    expect(await spoken).toEqual({ spokenText: '', interrupted: true });
  });

  it('plays the acknowledgement clip when no audio is ready in time, and never counts it as said', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { played, play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
      ack: { afterMs: 700, clip: new Uint8Array([9]) },
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const spoken = sink.speak(deltas, {
      lane: 'l',
      voice: 'v',
      signal: new AbortController().signal,
    });
    deltas.push({ type: 'text', text: 'Hm, let me think. ' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    await clock.advanceAsync(700);
    expect(played).toEqual([[9]]);
    sessions[0]?.audio.push(new Uint8Array([1]));
    sessions[0]?.audio.close();
    expect((await spoken).spokenText).toBe('Hm, let me think.');
    expect(played).toEqual([[9], [1]]);
  });

  it('through the reply channel: an interrupt while speaking stores only the spoken prefix', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const { play } = recordingPlayer();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play,
      clock,
      logger: createNullLogger(),
      charsPerSecond: 10,
    });
    const act = createVoiceAct({ sink, voice: 'v', guard: undefined });
    expect(act.target).toBe('discord:voice');
    const lane = new AbortController();
    const channel = createReplyChannel(act, 'discord:voice:42', lane.signal);
    const deltas = createAsyncQueue<ReplyDelta>();
    const delivered = channel.deliver(deltas, { runId: 'r1', audience: privateTo('discord:7') });
    deltas.push({ type: 'text', text: 'First part. ' });
    deltas.push({ type: 'text', text: 'Second part that runs on.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    sessions[0]?.audio.push(new Uint8Array([1]));
    await settle();
    clock.advance(500);
    // The stream already ended; she is still speaking when someone talks over her.
    lane.abort();
    const r = await delivered;
    expect(r.ok && r.value).toEqual({
      messageId: '',
      deliveredText: 'First part.',
      interrupted: true,
    });
  });

  it('a public reply without the output guard is not spoken', async () => {
    const { synth, sessions } = fakeSynth();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play: recordingPlayer().play,
      clock: createFakeClock(),
      logger: createNullLogger(),
    });
    const act = createVoiceAct({ sink, voice: 'v', guard: undefined });
    const r = await act.send({
      lane: 'discord:voice:1',
      runId: 'r',
      audience: { kind: 'public' },
      text: 'hi',
    });
    expect(r.ok).toBe(false);
    expect(sessions).toHaveLength(0);
  });
  it('tells the act when the first clause goes to her voice and when its first audio comes out', async () => {
    const clock = createFakeClock();
    const { synth, sessions } = fakeSynth();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play: recordingPlayer().play,
      clock,
      logger: createNullLogger(),
    });
    const stages: [string, number][] = [];
    const deltas = createAsyncQueue<ReplyDelta>();
    const spoken = sink.speak(deltas, {
      lane: 'discord:voice:1',
      voice: 'v',
      signal: new AbortController().signal,
      onStage: (s) => stages.push([s, clock.nowMs()]),
    });
    const t0 = clock.nowMs();
    clock.advance(100);
    deltas.push({ type: 'text', text: 'Hi there. ' });
    await settle();
    clock.advance(250);
    sessions[0]?.audio.push(new Uint8Array([1]));
    await settle();
    deltas.push({ type: 'text', text: 'More. ' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    sessions[0]?.audio.push(new Uint8Array([2]));
    sessions[0]?.audio.close();
    await spoken;
    expect(stages).toEqual([
      ['first_clause', t0 + 100],
      ['first_audio', t0 + 350],
    ]);
  });

  it('a public reply: the first piece goes to her voice at a comma once long enough, and the guard checks every piece first', async () => {
    const { synth, sessions } = fakeSynth();
    const sink = createVoiceSink({
      synth,
      format: FORMAT,
      play: recordingPlayer().play,
      clock: createFakeClock(),
      logger: createNullLogger(),
    });
    const guarded: string[] = [];
    const act = createVoiceAct({
      sink,
      voice: 'v',
      guard: {
        check: (said) => {
          guarded.push(said);
          return said.includes('canary') ? { ok: false, matchedIds: ['m1'] } : { ok: true };
        },
      },
      firstChunkMinChars: 20,
    });
    const deltas = createAsyncQueue<ReplyDelta>();
    const sent = act.send({
      lane: 'discord:voice:1',
      runId: 'r',
      audience: { kind: 'public' },
      stream: deltas,
    });
    deltas.push({ type: 'text', text: 'Well, I was just thinking about it, ' });
    await settle();
    // The first piece is out before the sentence is finished, after the guard saw it.
    expect(sessions[0]?.clauses).toEqual(['Well, I was just thinking about it, ']);
    expect(guarded).toEqual(['Well, I was just thinking about it, ']);
    sessions[0]?.audio.push(new Uint8Array([1]));
    await settle();
    deltas.push({ type: 'text', text: 'honestly, and then it hit me. ' });
    deltas.push({ type: 'text', text: 'The word is canary, by the way.' });
    deltas.push({ type: 'control', value: 'end' });
    await settle();
    // Later pieces end at sentence marks; the one the guard holds is never spoken.
    expect(sessions[0]?.clauses).toEqual([
      'Well, I was just thinking about it, ',
      'honestly, and then it hit me. ',
    ]);
    expect(guarded).toEqual([
      'Well, I was just thinking about it, ',
      'Well, I was just thinking about it, honestly, and then it hit me. ',
      'Well, I was just thinking about it, honestly, and then it hit me. The word is canary, by the way.',
    ]);
    sessions[0]?.audio.close();
    const r = await sent;
    expect(r.ok && r.value.deliveredText).toBe(
      'Well, I was just thinking about it, honestly, and then it hit me.',
    );
  });
});
