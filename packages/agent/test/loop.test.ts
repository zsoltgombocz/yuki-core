import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { err, ok } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { estimateTokens } from '@yuki/context';
import {
  SUMMARIZED_MARKER,
  messagesTokens,
  type AgentRunInput,
  type MoodClassifier,
  type PromiseChecker,
} from '../src/index.js';
import { MORGAN, setup } from './helpers.js';

function chatInput(extra: Partial<AgentRunInput> = {}): AgentRunInput {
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
    ...extra,
  };
}

describe('agent loop', () => {
  it('runs tools, feeds results back, and returns the parsed reply', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      '[mood: happy]\nit is 10:00!',
    );
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({
      outcome: 'replied',
      reply: { text: 'it is 10:00!', mood: 'happy' },
      steps: 2,
      toolCalls: [{ name: 'time_now', ok: true }],
    });
    const second = s.fake.requests[1]?.request.messages ?? [];
    expect(second.at(-1)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('2026-12-11T10:00'),
    });
    expect(s.runRows()).toEqual([{ outcome: 'replied', error: null }]);
  });

  it('logs one run line with models, fallback, latency, tokens, cost and tools', async () => {
    const s = setup({ captureLogs: true });
    s.fake.enqueue(
      {
        toolCalls: [
          { name: 'time_now', arguments: '{}' },
          { name: 'nope', arguments: '{}' },
        ],
      },
      'it is 10:00!',
    );
    await s.agent.run(chatInput());
    const line = s.logLines.find((l) => l.msg === 'agent run finished');
    expect(line).toMatchObject({
      kind: 'chat',
      outcome: 'replied',
      steps: 2,
      model: 'fake/chat',
      fallback: false,
      latency_ms: expect.any(Number),
      llm_ms: expect.any(Number),
      input_tokens: expect.any(Number),
      output_tokens: expect.any(Number),
      cached_tokens: expect.any(Number),
      cost_usd: expect.any(Number),
      tools: ['time_now', 'nope!'],
    });
    expect(line?.input_tokens).toBeGreaterThan(0);
  });

  it('the run line says when a fallback model answered', async () => {
    const s = setup({ captureLogs: true });
    s.fake.enqueueFor('fake/chat', { code: 'bad_request', message: 'no', retryable: false });
    s.fake.enqueueFor('fake/chat-fallback', 'hi from the fallback');
    await s.agent.run(chatInput());
    expect(s.logLines.find((l) => l.msg === 'agent run finished')).toMatchObject({
      model: 'fake/chat-fallback',
      fallback: true,
    });
  });

  it('returns invalid tool calls to the model as structured errors', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'remember', arguments: '{"kind":"gossip"}' }] },
      'oops, ok',
    );
    const r = await s.agent.run(chatInput());
    expect(r.toolCalls).toEqual([{ name: 'remember', ok: false }]);
    const toolMsg = s.fake.requests[1]?.request.messages.at(-1);
    expect(toolMsg?.role === 'tool' && JSON.parse(toolMsg.content).error.code).toBe(
      'invalid_arguments',
    );
  });

  it('stops at the step limit and records the outcome', async () => {
    const s = setup();
    s.fake.respond(() => ({ toolCalls: [{ name: 'time_now', arguments: '{}' }] }));
    const r = await s.agent.run(chatInput({ limits: { maxSteps: 3 } }));
    // Three tool steps, then the last answer without tools, which this model ignores too.
    expect(r).toMatchObject({ outcome: 'step_limit', steps: 4 });
    expect(r.reply).toBeUndefined();
    expect(s.runRows()[0]?.outcome).toBe('step_limit');
    expect(s.fake.requests.at(-1)?.request.tools ?? []).toEqual([]);
  });

  it('still answers at the step limit: one last call without tools, told to answer now', async () => {
    const s = setup();
    s.fake.respond((req) =>
      (req.tools ?? []).length === 0
        ? 'that did not work, the tool kept refusing. ask me again later.'
        : { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
    );
    const r = await s.agent.run(chatInput({ limits: { maxSteps: 3 } }));
    expect(r).toMatchObject({ outcome: 'replied', steps: 4 });
    expect(r.reply?.text).toContain('did not work');
    const last = s.fake.requests.at(-1)?.request;
    expect(last?.tools ?? []).toEqual([]);
    expect(JSON.stringify(last?.messages.at(-1))).toContain('Answer now in plain words');
  });

  it('turns a tool off after it fails the same way three times, and a reply still goes out', async () => {
    const s = setup();
    // The incident: the same invalid call again and again (11 times in the real run).
    s.fake.respond((req) =>
      (req.tools ?? []).some((t) => t.name === 'remember')
        ? { toolCalls: [{ name: 'remember', arguments: '{"kind":"gossip"}' }] }
        : 'fine, i could not save it. moving on.',
    );
    const r = await s.agent.run(chatInput());
    expect(r.outcome).toBe('replied');
    expect(r.reply?.text).toContain('could not save it');
    expect(r.toolCalls.filter((c) => c.name === 'remember')).toHaveLength(3);
    const told = JSON.stringify(s.fake.requests.at(-1)?.request.messages ?? []);
    expect(told).toContain('remember failed 3 times the same way (invalid_arguments)');
  });

  it('stops at the wall-time limit and records the outcome', async () => {
    const s = setup();
    let n = 0;
    s.fake.respond(() => {
      n++;
      s.clock.advance(40_000); // each model call "takes" 40 s
      return { toolCalls: [{ name: 'time_now', arguments: '{}' }] };
    });
    const r = await s.agent.run(chatInput());
    expect(r.outcome).toBe('time_limit');
    expect(n).toBe(3);
    expect(s.runRows()[0]).toEqual({ outcome: 'time_limit', error: 'wall-time limit reached' });
  });

  it('stores the final taint of the run', async () => {
    const s = setup();
    s.memories.write({ kind: 'note', content: 'comet secret' }, createTaint(privateTo(MORGAN.id)));
    s.fake.enqueue(
      { toolCalls: [{ name: 'memory_search', arguments: '{"query":"comet"}' }] },
      'ok',
    );
    const taint = createTaint(PUBLIC);
    await s.agent.run(
      chatInput({
        context: { audience: privateTo(MORGAN.id), taint, lane: 'x', turnAuthor: MORGAN },
      }),
    );
    const row = s.db.prepare<[], { taint_json: string }>('SELECT taint_json FROM runs').get();
    expect(JSON.parse(row?.taint_json ?? '{}')).toEqual(privateTo(MORGAN.id));
  });

  it('excludeTools: the tool is not offered, and a call to it anyway is refused', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'today_log', arguments: '{"line":"went for a walk"}' }] },
      'ok',
    );
    const r = await s.agent.run(chatInput({ excludeTools: ['today_log'] }));
    expect(r.toolCalls).toEqual([{ name: 'today_log', ok: false }]);
    const offered = (s.fake.requests[0]?.request.tools ?? []).map((t) => t.name);
    expect(offered).not.toContain('today_log');
    expect(offered).toContain('remember');
    expect(s.memories.list(privateTo(MORGAN.id), { kinds: ['today'] })).toEqual([]);
  });

  it('a private run refused notes_write is told what to use instead', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'notes_write', arguments: '{"path":"a.md","content":"x"}' }] },
      'ok',
    );
    await s.agent.run(chatInput({ excludeTools: ['notes_write'] }));
    const toolMsg = s.fake.requests[1]?.request.messages.at(-1);
    expect(toolMsg?.role).toBe('tool');
    const body = toolMsg?.role === 'tool' ? JSON.parse(toolMsg.content) : {};
    expect(body.error.code).toBe('not_available');
    expect(body.error.message).toContain('journal_write');
  });

  it('onlyTools: only those are offered, and a call to any other is refused', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'remember', arguments: '{"kind":"note","content":"x"}' }] },
      'ok',
    );
    const r = await s.agent.run(chatInput({ onlyTools: ['web_search', 'web_fetch'] }));
    expect(r.toolCalls).toEqual([{ name: 'remember', ok: false }]);
    const offered = (s.fake.requests[0]?.request.tools ?? []).map((t) => t.name).sort();
    expect(offered).toEqual(['web_fetch', 'web_search']);
  });

  it('ignores malformed mood tags', async () => {
    const s = setup();
    s.fake.enqueue('[mood: furious]\nhey');
    const r = await s.agent.run(chatInput());
    expect(r.reply).toEqual({ text: 'hey' });
  });

  it('strips a transcript-style speaker label copied from the context (seen in two-people)', async () => {
    const s = setup();
    s.fake.enqueue('[21:06] Yuki: [mood: playful]\nokay but which one is the sequel');
    const r = await s.agent.run(chatInput());
    expect(r.reply).toEqual({ text: 'okay but which one is the sequel', mood: 'playful' });
  });
});

describe('mood after the fact: post_classify', () => {
  const classifier = (
    result: Awaited<ReturnType<MoodClassifier['classify']>>,
  ): MoodClassifier & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      classify: (reply) => {
        calls.push(reply);
        return Promise.resolve(result);
      },
    };
  };

  it('a post_classify model gets its mood from the classifier; stray fragments are stripped', async () => {
    const c = classifier(ok('shy'));
    const s = setup({ mood: { classifier: c, modeOf: () => 'post_classify' } });
    s.fake.enqueue('[mood: shy\n...wait. you mean that?');
    const r = await s.agent.run(chatInput());
    expect(r.reply).toEqual({ text: '...wait. you mean that?', mood: 'shy' });
    expect(c.calls).toEqual(['...wait. you mean that?']);
    expect(s.traces.read(r.runId, { kind: 'operator' })?.mood).toEqual({
      source: 'classifier',
      value: 'shy',
    });
  });

  it('an inline model is not classified; its own tag is traced', async () => {
    const c = classifier(ok('sad'));
    const s = setup({ mood: { classifier: c, modeOf: () => 'inline' } });
    s.fake.enqueue('[mood: happy]\nyay');
    const r = await s.agent.run(chatInput());
    expect(r.reply).toEqual({ text: 'yay', mood: 'happy' });
    expect(c.calls).toEqual([]);
    expect(s.traces.read(r.runId, { kind: 'operator' })?.mood).toEqual({
      source: 'tag',
      value: 'happy',
    });
  });

  it('a failed classification sends the reply without a mood', async () => {
    const c = classifier(err({ code: 'server', message: 'down', retryable: false }));
    const s = setup({ mood: { classifier: c, modeOf: () => 'post_classify' } });
    s.fake.enqueue('hello there');
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', reply: { text: 'hello there' } });
    expect(r.reply?.mood).toBeUndefined();
    expect(s.traces.read(r.runId, { kind: 'operator' })?.mood).toEqual({
      source: 'classifier',
      value: null,
      error: 'server',
    });
  });

  it('with deferMood the label waits for delivery and never delays the reply', async () => {
    const c = classifier(ok('curious'));
    const s = setup({ mood: { classifier: c, modeOf: () => 'post_classify' } });
    s.fake.enqueue('wait, which one?');
    const r = await s.agent.run(chatInput({ deferMood: true }));
    expect(r.reply).toEqual({ text: 'wait, which one?' });
    expect(c.calls).toEqual([]);
    const after = await r.afterDelivery?.();
    expect(after?.mood).toBe('curious');
    expect(c.calls).toEqual(['wait, which one?']);
    expect(s.traces.read(r.runId, { kind: 'operator' })?.mood).toEqual({
      source: 'classifier',
      value: 'curious',
    });
  });

  it('an inline model that wrote no tag is labelled after delivery; without deferMood it is not', async () => {
    const c = classifier(ok('happy'));
    const s = setup({ mood: { classifier: c, modeOf: () => 'inline' } });
    s.fake.enqueue('yay', 'yay again');
    const r = await s.agent.run(chatInput({ deferMood: true }));
    expect(r.reply?.mood).toBeUndefined();
    expect((await r.afterDelivery?.())?.mood).toBe('happy');
    const plain = await s.agent.run(chatInput());
    expect(plain.afterDelivery).toBeUndefined();
    expect(c.calls).toEqual(['yay']);
  });

  it('a tagged reply needs no label after delivery', async () => {
    const c = classifier(ok('sad'));
    const s = setup({ mood: { classifier: c, modeOf: () => 'inline' } });
    s.fake.enqueue('[mood: happy]\nyay');
    const r = await s.agent.run(chatInput({ deferMood: true }));
    expect(r.reply).toEqual({ text: 'yay', mood: 'happy' });
    expect(r.afterDelivery).toBeUndefined();
    expect(c.calls).toEqual([]);
  });

  it('the trace records the provider that served the call', async () => {
    const s = setup();
    s.fake.enqueue({ content: 'hi', provider: 'DeepInfra' });
    const r = await s.agent.run(chatInput());
    expect(s.traces.read(r.runId, { kind: 'operator' })?.llm[0]?.response?.provider).toBe(
      'DeepInfra',
    );
  });
});

describe('output guard: tool calls written as text', () => {
  const op = { kind: 'operator' } as const;

  it('retries once with a correction note; a clean retry goes out', async () => {
    const s = setup();
    s.fake.enqueue(
      'okay! `promise_add(remind Morgan to go to bed at 23:30)` done',
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      'okay, noted ✨',
    );
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', reply: { text: 'okay, noted ✨' } });
    const retry = s.fake.requests[1]?.request.messages ?? [];
    expect(retry.at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('wrote a tool call as text'),
    });
    expect(s.fake.requests[1]?.model).toBe('fake/chat');
    expect(s.traces.read(r.runId, op)?.toolLeaks).toEqual([
      {
        model: 'fake/chat',
        snippet: 'promise_add(remind Morgan to go to bed at 23:30)` done',
        action: 'retry',
      },
    ]);
  });

  it('a second leak goes to the fallback model for the rest of the run', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', 'promise_add(bed at 23:30)', 'sure: promise_add(bed)');
    s.fake.enqueueFor('fake/chat-fallback', 'okay, i will remind you 🌙');
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', reply: { text: 'okay, i will remind you 🌙' } });
    expect(s.fake.requests.map((q) => q.model)).toEqual([
      'fake/chat',
      'fake/chat',
      'fake/chat-fallback',
    ]);
    expect(s.traces.read(r.runId, op)?.toolLeaks?.map((l) => l.action)).toEqual([
      'retry',
      'fallback',
    ]);
  });

  it('when the fallback leaks too, nothing is sent', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', 'web_search(cats)', 'web_search(cats)');
    s.fake.enqueueFor('fake/chat-fallback', '`schedule_once(at="23:30")`');
    const r = await s.agent.run(chatInput());
    expect(r.outcome).toBe('no_reply');
    expect(r.reply).toBeUndefined();
    expect(s.traces.read(r.runId, op)?.toolLeaks?.map((l) => l.action)).toEqual([
      'retry',
      'fallback',
      'dropped',
    ]);
  });

  it('ordinary prose and parentheses pass', async () => {
    const s = setup();
    s.fake.enqueue('i remember (vaguely) that web search was slow today');
    const r = await s.agent.run(chatInput());
    expect(r.outcome).toBe('replied');
    expect(s.fake.requests).toHaveLength(1);
  });
});

describe('empty promise guard', () => {
  const op = { kind: 'operator' } as const;

  it('"let me check" without a lookup is retried with a note; the retry calls the tool', async () => {
    const s = setup();
    s.fake.enqueue(
      'oh no you missed it? let me check who won',
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      { toolCalls: [{ name: 'web_search', arguments: '{"query":"f1 winner"}' }] },
      'it was a wild one!',
    );
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', reply: { text: 'it was a wild one!' } });
    const retry = s.fake.requests[1]?.request.messages ?? [];
    expect(retry.at(-1)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('but you did not call a tool for it'),
    });
    expect(s.traces.read(r.runId, op)?.promiseWithoutAction).toEqual([
      {
        model: 'fake/chat',
        phrase: 'let me check',
        expected: expect.arrayContaining(['web_search']),
        action: 'retry',
      },
    ]);
  });

  it('a second empty promise goes to the fallback; a third is sent as is', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', "i'll remember that!", 'okay okay, ill remember it');
    s.fake.enqueueFor('fake/chat-fallback', "noted, i'll remember 🥺");
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', reply: { text: "noted, i'll remember 🥺" } });
    expect(s.fake.requests.map((q) => q.model)).toEqual([
      'fake/chat',
      'fake/chat',
      'fake/chat-fallback',
    ]);
    expect(s.traces.read(r.runId, op)?.promiseWithoutAction?.map((p) => p.action)).toEqual([
      'retry',
      'fallback',
      'sent',
    ]);
  });

  it('a third unscheduled reminder promise is sent with an alert to the owner', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', "i'll remind you at 23:30", "sure, i'll remind you");
    s.fake.enqueueFor('fake/chat-fallback', "okay, i'll ping you at 23:30 🌙");
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({
      outcome: 'replied',
      reply: { text: "okay, i'll ping you at 23:30 🌙" },
    });
    expect(s.notices).toContainEqual({
      type: 'promise_without_schedule',
      runId: r.runId,
      lane: 'discord:dm:1000000000000000001',
    });
  });

  it('a third empty promise of another kind is sent without an alert', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', "i'll remember that!", 'okay okay, ill remember it');
    s.fake.enqueueFor('fake/chat-fallback', "noted, i'll remember 🥺");
    await s.agent.run(chatInput());
    expect(s.notices.some((n) => n.type === 'promise_without_schedule')).toBe(false);
  });

  it('a leak and an empty promise share the strikes', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', 'web_search(cats)', 'let me check');
    s.fake.enqueueFor('fake/chat-fallback', 'web_search(dogs)');
    const r = await s.agent.run(chatInput());
    expect(r.outcome).toBe('no_reply');
    const t = s.traces.read(r.runId, op);
    expect(t?.toolLeaks?.map((l) => l.action)).toEqual(['retry', 'dropped']);
    expect(t?.promiseWithoutAction?.map((p) => p.action)).toEqual(['fallback']);
  });
});

describe('promise enforcement', () => {
  const checker = (verdict: { commitment: boolean; what?: string }): PromiseChecker => ({
    check: () => Promise.resolve(ok(verdict)),
  });

  it('records a commitment she did not record herself, without asking the model again', async () => {
    const s = setup({ checker: checker({ commitment: true, what: 'read the lyrics' }) });
    s.fake.enqueue("sure, I'll read the lyrics tonight!");
    const r = await s.agent.run(chatInput());
    expect(r.promise).toEqual({ status: 'flagged', what: 'read the lyrics', resolved: true });
    expect(r.reply?.text).toBe("sure, I'll read the lyrics tonight!");
    expect(
      s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'] }).map((m) => m.content),
    ).toEqual(['read the lyrics']);
    // One model call: the reply. No follow-up asks the chat model to call promise_add.
    expect(s.fake.requests).toHaveLength(1);
    expect(s.notices.some((n) => n.type === 'promise_unrecorded')).toBe(false);
  });

  it('the check sees the conversation before the reply, so a vague promise is named by what it is about', async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const s = setup({
      checker: {
        check: (_reply, _signal, _runId, context) => {
          seen.push(context);
          return Promise.resolve(
            ok({ commitment: true, what: 'search X for posts that mention me' }),
          );
        },
      },
    });
    s.fake.enqueue("fine, i'll give it another shot.");
    await s.agent.run(
      chatInput({
        messages: [
          { role: 'user', content: 'your X reading is set up, have a look who talks about you' },
          { role: 'assistant', content: "finally. i'll go see who's talking about me." },
          { role: 'user', content: '<turn notes> try again, I had to add credits' },
        ],
        said: 'try again, I had to add credits',
      }),
    );
    expect(seen[0]).toEqual([
      'Them: your X reading is set up, have a look who talks about you',
      "Her: finally. i'll go see who's talking about me.",
      'Them: try again, I had to add credits',
    ]);
    expect(
      s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'] }).map((m) => m.content),
    ).toEqual(['search X for posts that mention me']);
  });

  it('does not record an equal open promise twice', async () => {
    const s = setup({ checker: checker({ commitment: true, what: 'read the lyrics' }) });
    s.fake.enqueue("I'll read the lyrics", 'yes, the lyrics, promised');
    await s.agent.run(chatInput());
    const r = await s.agent.run(chatInput());
    expect(r.promise).toEqual({ status: 'flagged', what: 'read the lyrics', resolved: true });
    expect(s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'] })).toHaveLength(1);
  });

  it('runs after delivery with deferPromiseCheck and records it then', async () => {
    const s = setup({ checker: checker({ commitment: true, what: 'send the map' }) });
    s.fake.enqueue("I'll send you the map tomorrow");
    const r = await s.agent.run(chatInput({ deferPromiseCheck: true }));
    expect(r.promise).toEqual({ status: 'not_checked' });
    expect(s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'] })).toHaveLength(0);
    const after = await r.afterDelivery?.();
    expect(after?.promise).toEqual({ status: 'flagged', what: 'send the map', resolved: true });
    expect(s.traces.read(r.runId, { kind: 'operator' })?.promise).toEqual(after?.promise);
    expect(
      s.memories.list(privateTo(MORGAN.id), { kinds: ['promise'] }).map((m) => m.content),
    ).toEqual(['send the map']);
  });

  it('warns in the activity log only when recording it fails', async () => {
    const s = setup({ checker: checker({ commitment: true, what: 'x'.repeat(40) }) });
    s.fake.enqueue("I'll check the news later");
    // A run with no person to promise it to: the recording itself fails.
    const audience = privateTo(MORGAN.id);
    const r = await s.agent.run(
      chatInput({ context: { audience, taint: createTaint(audience), lane: 'discord:dm:1' } }),
    );
    expect(r.promise).toMatchObject({ status: 'flagged', resolved: false });
    expect(s.notices).toContainEqual(expect.objectContaining({ type: 'promise_unrecorded' }));
  });

  it('does not flag when promise_add was called or there is no commitment', async () => {
    const s = setup({ checker: checker({ commitment: true }) });
    s.fake.enqueue(
      { toolCalls: [{ name: 'promise_add', arguments: '{"what":"x"}' }] },
      "I'll do x",
    );
    expect((await s.agent.run(chatInput())).promise).toEqual({ status: 'ok' });
    const t = setup({ checker: checker({ commitment: false }) });
    t.fake.enqueue('just chatting');
    expect((await t.agent.run(chatInput())).promise).toEqual({ status: 'ok' });
  });

  it('a failing classifier does not break the reply', async () => {
    const s = setup({
      checker: {
        check: () => Promise.resolve(err({ code: 'server', message: 'x', retryable: true })),
      },
    });
    s.fake.enqueue("I'll look");
    const r = await s.agent.run(chatInput());
    expect(r).toMatchObject({ outcome: 'replied', promise: { status: 'not_checked' } });
  });
});

describe('per-run token ceiling', () => {
  function seedLong(s: ReturnType<typeof setup>) {
    for (let i = 0; i < 6; i++) {
      s.memories.write(
        { kind: 'note', content: `comet ${String(i)} ${'tail dust ion '.repeat(60)}` },
        createTaint(PUBLIC),
      );
    }
  }

  it('summarizes the oldest tool results with the utility role instead of failing', async () => {
    const s = setup();
    seedLong(s);
    const schema = estimateTokens(JSON.stringify(s.registry.definitions('chat')));
    s.fake.enqueueFor(
      'fake/chat',
      { toolCalls: [{ name: 'memory_search', arguments: '{"query":"comet"}' }] },
      { toolCalls: [{ name: 'memory_search', arguments: '{"query":"comet dust"}' }] },
      'comets are dusty',
    );
    s.fake.enqueueFor(
      'fake/util',
      'Six notes about comets: tails, dust, ions.',
      'Same six comet notes.',
    );
    const r = await s.agent.run(chatInput({ limits: { maxRunTokens: schema + 2500 } }));
    expect(r.outcome).toBe('replied');
    const utility = s.fake.requests.filter((q) => q.model === 'fake/util');
    expect(utility.length).toBeGreaterThanOrEqual(1);
    expect(utility[0]?.request.messages[1]?.content).toContain('comet 0');
    const last =
      s.fake.requests.filter((q) => q.model === 'fake/chat').at(-1)?.request.messages ?? [];
    const firstTool = last.find((m) => m.role === 'tool');
    expect(firstTool?.content).toContain(SUMMARIZED_MARKER);
    expect(firstTool?.content).toContain('Six notes about comets');
    expect(schema + messagesTokens(last)).toBeLessThanOrEqual(schema + 2500 + 200);
    expect(
      s.db
        .prepare("SELECT count(*) AS n FROM llm_calls WHERE purpose = 'tool_result_summary'")
        .get(),
    ).not.toEqual({ n: 0 });
  });

  it('a failed summary falls back to a cut and the run continues', async () => {
    const s = setup();
    seedLong(s);
    const schema = estimateTokens(JSON.stringify(s.registry.definitions('chat')));
    s.fake.enqueueFor(
      'fake/chat',
      { toolCalls: [{ name: 'memory_search', arguments: '{"query":"comet"}' }] },
      'ok',
    );
    s.fake.enqueueFor('fake/util', { code: 'bad_request', message: 'nope', retryable: false });
    const r = await s.agent.run(chatInput({ limits: { maxRunTokens: schema + 600 } }));
    expect(r.outcome).toBe('replied');
    const last =
      s.fake.requests.filter((q) => q.model === 'fake/chat').at(-1)?.request.messages ?? [];
    expect(last.find((m) => m.role === 'tool')?.content).toContain(SUMMARIZED_MARKER);
  });

  it('stays out of the way under the ceiling', async () => {
    const s = setup();
    s.fake.enqueue({ toolCalls: [{ name: 'time_now', arguments: '{}' }] }, 'hi');
    await s.agent.run(chatInput());
    expect(s.fake.requests.filter((q) => q.model === 'fake/util')).toEqual([]);
  });
});

describe('run traces', () => {
  const op = { kind: 'operator' } as const;

  it('every run writes a trace: requests, raw responses with mood tag, tool calls and full results', async () => {
    const s = setup();
    s.fake.enqueue(
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      '[mood: happy]\nit is 10:00!',
    );
    const r = await s.agent.run(chatInput());
    const t = s.traces.read(r.runId, op);
    expect(t).toMatchObject({ runId: r.runId, kind: 'chat', purpose: 'reply', outcome: 'replied' });
    expect(t?.visibility).toEqual(privateTo(MORGAN.id));
    expect(t?.llm).toHaveLength(2);
    expect(t?.llm[0]?.request).toEqual([{ role: 'user', content: 'hi' }]);
    expect(t?.llm[0]?.response?.toolCalls).toEqual([{ name: 'time_now', arguments: '{}' }]);
    expect(t?.llm[1]?.response?.content).toBe('[mood: happy]\nit is 10:00!');
    expect(t?.tools[0]).toMatchObject({ name: 'time_now', ok: true });
    expect(t?.tools[0]?.result).toMatch(/\d/);
  });

  it('failed runs write a trace too', async () => {
    const s = setup();
    s.fake.enqueueFor('fake/chat', { code: 'bad_request', message: 'no', retryable: false });
    s.fake.enqueueFor('fake/chat-fallback', {
      code: 'bad_request',
      message: 'no',
      retryable: false,
    });
    const failed = await s.agent.run(chatInput());
    expect(failed.outcome).toBe('llm_error');
    const t = s.traces.read(failed.runId, op);
    expect(t?.outcome).toBe('llm_error');
    expect(t?.error).toContain('all_models_failed');
    expect(t?.llm[0]?.error).toContain('all_models_failed');

    for (let i = 0; i < 10; i++)
      s.fake.enqueue({ toolCalls: [{ name: 'time_now', arguments: '{}' }] });
    const looped = await s.agent.run(chatInput({ limits: { maxSteps: 2 } }));
    expect(s.traces.read(looped.runId, op)?.outcome).toBe('step_limit');
  });

  it('a [rationale: …] block goes to the trace, labeled, never into the reply', async () => {
    const s = setup();
    s.fake.enqueue(
      '[mood: calm]\nsure, tomorrow at 9.\n[rationale: the owner asked twice; I kept it short.]',
    );
    const r = await s.agent.run(chatInput());
    expect(r.reply?.text).toBe('sure, tomorrow at 9.');
    expect(s.traces.read(r.runId, op)?.rationale).toEqual({
      label: "the model's own explanation (not verified)",
      text: 'the owner asked twice; I kept it short.',
    });
  });

  it('no tool can read traces', () => {
    const s = setup();
    for (const kind of ['chat', 'proactive', 'slow'] as const)
      expect(
        s.registry
          .definitions(kind)
          .map((d) => d.name)
          .join(' '),
      ).not.toMatch(/trace/);
  });
});

describe('context rebuilds inside a run', () => {
  it('after a too-long retry, later steps keep the smaller context and the trace shows it', async () => {
    const s = setup();
    const asked: number[] = [];
    s.fake.enqueue(
      { code: 'context_too_long', message: 'maximum context length exceeded', retryable: false },
      { toolCalls: [{ name: 'time_now', arguments: '{}' }] },
      'done',
    );
    const r = await s.agent.run(
      chatInput({
        messages: [{ role: 'user', content: 'big context' }],
        contextLimit: 10_000,
        rebuildContext: (limit) => {
          asked.push(limit);
          return [{ role: 'user', content: `small context ${String(limit)}` }];
        },
      }),
    );
    expect(r.outcome).toBe('replied');
    expect(asked).toEqual([7000]);
    const step2 = s.fake.requests[2]?.request.messages ?? [];
    expect(step2[0]).toEqual({ role: 'user', content: 'small context 7000' });
    expect(step2.some((m) => m.role === 'tool')).toBe(true);
    expect(JSON.stringify(step2)).not.toContain('big context');
    const t = s.traces.read(r.runId, { kind: 'operator' });
    expect(t?.llm[0]).toMatchObject({
      contextLimit: 10_000,
      adjustments: [{ model: 'fake/chat', reason: 'too_long', limitTokens: 7000 }],
      request: [{ role: 'user', content: 'small context 7000' }],
    });
    expect(t?.llm[1]?.contextLimit).toBe(7000);
  });
});
