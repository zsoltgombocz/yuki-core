import { describe, expect, it } from 'vitest';
import { ok } from '@yuki/kernel';
import { privateTo } from '@yuki/memory';
import type { ReplyDelta } from '@yuki/orchestrator';
import type { OutputGuard, TextSink, YukiOutput } from '@yuki/outputs';
import { createTalkAct, createTextAct } from '../src/acts.js';

async function* from(...ds: ReplyDelta[]): AsyncIterable<ReplyDelta> {
  for (const d of ds) yield await Promise.resolve(d);
}

const recordingSink = (): TextSink & { got: YukiOutput[] } => {
  const got: YukiOutput[] = [];
  return {
    kind: 'text',
    got,
    typing: () => () => undefined,
    deliver(out) {
      got.push(out);
      return Promise.resolve(ok({ platformMessageIds: ['P1'] }));
    },
  };
};

const canaryGuard: OutputGuard = {
  check: (text) =>
    Promise.resolve(
      text.includes('greenbanana42') ? { ok: false, matchedIds: ['m1'] } : { ok: true },
    ),
};

const morgan = privateTo('discord:1000000000000000001');

describe('act adapters', () => {
  it('a text act collects the stream and hands the whole text with its audience and record to the sink', async () => {
    const sink = recordingSink();
    const act = createTextAct('discord', sink);
    const r = await act.send({
      lane: 'discord:dm:1',
      runId: 'R1',
      audience: morgan,
      stream: from(
        { type: 'mood', mood: 'happy', intensity: 1 },
        { type: 'text', text: 'hello ' },
        { type: 'text', text: 'there' },
        { type: 'control', value: 'end' },
      ),
      replyToEventId: 'E1',
      record: { sessionId: 'S1', eventIds: ['E1'], label: () => morgan },
    });
    expect(r).toEqual({ ok: true, value: { messageId: 'P1', deliveredText: 'hello there' } });
    expect(sink.got).toEqual([
      {
        runId: 'R1',
        channel: 'discord:dm:1',
        audience: morgan,
        text: 'hello there',
        mood: 'happy',
        replyToEventId: 'E1',
        record: { sessionId: 'S1', label: morgan, eventIds: ['E1'] },
      },
    ]);
  });

  it('the talk act passes clauses to the page as they come, then the whole reply', async () => {
    const sink = recordingSink();
    const deltas: string[] = [];
    const act = createTalkAct({
      talk: { delta: (_lane, id, text) => deltas.push(`${id}:${text}`), retract: () => undefined },
      sink,
      guard: canaryGuard,
    });
    const r = await act.send({
      lane: 'web:talk:x',
      runId: 'R2',
      audience: morgan,
      stream: from(
        { type: 'text', text: 'One. ' },
        { type: 'text', text: 'Two.' },
        { type: 'control', value: 'end' },
      ),
    });
    expect(r.ok && r.value.deliveredText).toBe('One. Two.');
    expect(deltas).toEqual(['R2:One. ', 'R2:Two.']);
    expect(sink.got.map((o) => o.text)).toEqual(['One. Two.']);
  });

  it('a public stream passes the output guard clause by clause: a private clause never leaves', async () => {
    const sink = recordingSink();
    const deltas: string[] = [];
    const act = createTalkAct({
      talk: { delta: (_lane, _id, text) => deltas.push(text), retract: () => undefined },
      sink,
      guard: canaryGuard,
    });
    const r = await act.send({
      lane: 'web:talk:x',
      runId: 'R3',
      audience: { kind: 'public' },
      stream: from(
        { type: 'text', text: 'Sure thing. The key is green' },
        { type: 'text', text: 'banana42. Bye.' },
        { type: 'control', value: 'end' },
      ),
    });
    expect(deltas).toEqual(['Sure thing. ']);
    expect(r.ok && r.value.deliveredText).toBe('Sure thing.');
    expect(sink.got.map((o) => o.text)).toEqual(['Sure thing.']);
    expect(JSON.stringify(sink.got)).not.toContain('greenbanana42');
  });

  it('the whole reply held at the end after pieces were shown: the page takes them back, logged', async () => {
    const deltas: string[] = [];
    const retracted: string[] = [];
    const logged: { code: string; chars: number }[] = [];
    const holding: TextSink = {
      kind: 'text',
      typing: () => () => undefined,
      deliver: () =>
        Promise.resolve({ ok: false, error: { code: 'held_by_guard', message: 'held' } }),
    };
    const act = createTalkAct({
      talk: {
        delta: (_lane, _id, text) => deltas.push(text),
        retract: (lane, id) => retracted.push(`${lane}:${id}`),
      },
      sink: holding,
      guard: canaryGuard,
      onRetract: (r) => logged.push({ code: r.code, chars: r.chars }),
    });
    const r = await act.send({
      lane: 'web:talk:x',
      runId: 'R5',
      audience: morgan,
      stream: from({ type: 'text', text: 'One. Two.' }, { type: 'control', value: 'end' }),
    });
    expect(r.ok).toBe(false);
    expect(deltas).toEqual(['One. Two.']);
    expect(retracted).toEqual(['web:talk:x:R5']);
    expect(logged).toEqual([{ code: 'held_by_guard', chars: 9 }]);
  });

  it('a public stream without an output guard says nothing', async () => {
    const sink = recordingSink();
    const act = createTalkAct({
      talk: { delta: () => undefined, retract: () => undefined },
      sink,
      guard: undefined,
    });
    const r = await act.send({
      lane: 'web:talk:x',
      runId: 'R4',
      audience: { kind: 'public' },
      stream: from({ type: 'text', text: 'hi' }, { type: 'control', value: 'end' }),
    });
    expect(r.ok).toBe(false);
    expect(sink.got).toEqual([]);
  });
});
