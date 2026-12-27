import { createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ok } from '@yuki/kernel';
import {
  createDeltaChannel,
  createReplyStreamParser,
  createToolRegistry,
  defineTool,
  type AgentRunInput,
  type ReplyDelta,
  type ToolOutcome,
} from '../src/index.js';
import { MORGAN, setup } from './helpers.js';

function chatInput(onDelta: (d: ReplyDelta) => void): AgentRunInput {
  const audience = privateTo(MORGAN.id);
  return {
    kind: 'chat',
    role: 'chat',
    origin: 'owner_dm',
    purpose: 'reply',
    messages: [{ role: 'user', content: 'hi' }],
    context: {
      audience,
      taint: createTaint(audience),
      lane: 'discord:dm:1000000000000000001',
      turnAuthor: MORGAN,
      subject: MORGAN,
    },
    onDelta,
  };
}

const textOf = (ds: readonly ReplyDelta[]) =>
  ds.flatMap((d) => (d.type === 'text' ? [d.text] : [])).join('');

describe('reply stream parser', () => {
  it('turns the leading mood tag into a mood delta and never shows it', () => {
    const p = createReplyStreamParser();
    const out = [
      ...['[mo', 'od: hap', 'py]\n', 'Hello there, ', 'how are you? ', 'I am fine'].flatMap((c) =>
        p.feed(c),
      ),
      ...p.end(),
    ];
    expect(out[0]).toEqual({ type: 'mood', mood: 'happy', intensity: 1 });
    expect(textOf(out)).toBe('Hello there, how are you? I am fine');
    expect(JSON.stringify(out)).not.toContain('mood:');
  });

  it('drops a copied speaker label, stray tags and the rationale block', () => {
    const p = createReplyStreamParser();
    const out = [
      ...['Yuki: sure thing, ', 'I [mood: calm] can. ', 'Done.\n[rationale: becau', 'se]'].flatMap(
        (c) => p.feed(c),
      ),
      ...p.end(),
    ];
    expect(textOf(out)).toBe('sure thing, I  can. Done.');
    expect(out.some((d) => d.type === 'mood')).toBe(false);
  });

  it('releases text in clauses before the stream ends', () => {
    const p = createReplyStreamParser();
    const early = p.feed('This is a long first sentence that should go out early. And then');
    expect(textOf(early)).toBe('This is a long first sentence that should go out early.');
    expect(textOf(p.end())).toBe(' And then');
  });

  it('the delta channel yields pushed deltas in order and ends on close', async () => {
    const ch = createDeltaChannel();
    ch.push({ type: 'text', text: 'a' });
    void Promise.resolve().then(() => {
      ch.push({ type: 'text', text: 'b' });
      ch.close();
    });
    const got: ReplyDelta[] = [];
    for await (const d of ch.deltas) got.push(d);
    expect(textOf(got)).toBe('ab');
  });
});

describe('agent loop streaming', () => {
  it('streams the reply in order after a tool-call step: mood first, text, end; the tag is stripped', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      '[mood: happy]\nIt is ten o’clock, and the sun is out. Enjoy it!',
    );
    const deltas: ReplyDelta[] = [];
    const r = await s.agent.run(chatInput((d) => deltas.push(d)));
    expect(r).toMatchObject({
      outcome: 'replied',
      reply: { text: 'It is ten o’clock, and the sun is out. Enjoy it!', mood: 'happy' },
      toolCalls: [{ name: 'time_now', ok: true }],
    });
    expect(deltas[0]).toEqual({ type: 'mood', mood: 'happy', intensity: 1 });
    expect(textOf(deltas)).toBe('It is ten o’clock, and the sun is out. Enjoy it!');
    expect(deltas.filter((d) => d.type === 'text').length).toBeGreaterThan(1);
    expect(deltas.at(-1)).toEqual({ type: 'control', value: 'end' });
    expect(JSON.stringify(deltas)).not.toContain('[mood');
  });

  it('interrupts and streams again when a guard rejects the streamed reply', async () => {
    const s = setup();
    s.fake.enqueue('time_now()', 'It is ten.');
    const deltas: ReplyDelta[] = [];
    const r = await s.agent.run(chatInput((d) => deltas.push(d)));
    expect(r.reply?.text).toBe('It is ten.');
    const i = deltas.findIndex((d) => d.type === 'control' && d.value === 'interrupt');
    expect(i).toBeGreaterThan(0);
    expect(textOf(deltas.slice(i))).toBe('It is ten.');
  });

  it('falls back to a plain call when the stream fails before any text', async () => {
    const s = setup();
    s.fake.enqueue(
      { code: 'bad_request', message: 'no streaming here', retryable: false },
      'Plain answer.',
    );
    const deltas: ReplyDelta[] = [];
    const r = await s.agent.run(chatInput((d) => deltas.push(d)));
    expect(r.reply?.text).toBe('Plain answer.');
    expect(textOf(deltas)).toBe('Plain answer.');
    expect(deltas.at(-1)).toEqual({ type: 'control', value: 'end' });
  });
});

describe('tool registry outcome listener', () => {
  it('reports every call with its code and the bad paths, never the output', async () => {
    const s = setup();
    const seen: ToolOutcome[] = [];
    const registry = createToolRegistry({
      tools: [
        defineTool({
          name: 'count',
          description: 'x',
          schema: z.strictObject({ n: z.number().max(3) }),
          timeoutMs: 1000,
          resultCap: 100,
          execute: () => Promise.resolve(ok('SECRET OUTPUT')),
        }),
      ],
      toolCalls: { record: () => 'id' },
      onOutcome: (o) => {
        seen.push(o);
        throw new Error('a broken listener does not break the call');
      },
    });
    const c = s.dmCtx(MORGAN);
    expect((await registry.call('count', '{"n":1}', c)).ok).toBe(true);
    await registry.call('count', '{"n":9}', c);
    await registry.call('nope', '{}', c);
    expect(seen).toEqual([
      { tool: 'count', ok: true, known: true },
      { tool: 'count', ok: false, known: true, code: 'invalid_arguments', badPaths: ['n'] },
      { tool: 'nope', ok: false, known: false, code: 'unknown_tool' },
    ]);
    expect(JSON.stringify(seen)).not.toContain('SECRET');
  });
});
