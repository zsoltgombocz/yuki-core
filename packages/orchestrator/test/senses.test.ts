import { describe, expect, it } from 'vitest';
import { ok } from '@yuki/kernel';
import { privateTo } from '@yuki/memory';
import {
  actFor,
  collectReply,
  createReplyChannel,
  createPerceptBus,
  gateClauses,
  policyFor,
  textStream,
  type ActAdapter,
  type Percept,
  type ReplyDelta,
  type SenseAdapter,
} from '../src/index.js';
import { OWNER, dmLane, world } from './harness.js';

const talkLane = `talk:${OWNER.id}`;
const webTalk = (w: ReturnType<typeof world>, text: string) =>
  w.publish({
    kind: 'message',
    source: 'web_chat',
    channel: talkLane,
    person: OWNER,
    text,
    addressed: true,
    visibility: privateTo(OWNER.id),
  });

describe('per-source policies', () => {
  it('built-ins: web talk 300 ms, voice 0 ms with a per-clause guard, Discord the global window', () => {
    const oc = { aggregation_window_ms: 4000, sources: {} };
    expect(policyFor(oc, 'web_talk').aggregationWindowMs).toBe(300);
    expect(policyFor(oc, 'voice')).toMatchObject({
      aggregationWindowMs: 0,
      guardProfile: 'per_clause',
      contextProfile: 'lean',
    });
    expect(policyFor(oc, 'discord_dm').aggregationWindowMs).toBe(4000);
    // The talk page and voice stream their replies; Discord gets a whole message.
    expect(policyFor(oc, 'web_talk').stream).toBe(true);
    expect(policyFor(oc, 'voice').stream).toBe(true);
    expect(policyFor(oc, 'discord_dm').stream).toBe(false);
    expect(policyFor({ ...oc, sources: { web_talk: { stream: false } } }, 'web_talk').stream).toBe(
      false,
    );
    expect(
      policyFor({ ...oc, sources: { web_talk: { aggregation_window_ms: 0 } } }, 'web_talk')
        .aggregationWindowMs,
    ).toBe(0);
  });

  it('a talk-page message starts its turn after 300 ms, a Discord DM after the 4 s window', async () => {
    const w = world();
    await webTalk(w, 'szia');
    await w.advance(299);
    expect(w.started).toHaveLength(0);
    await w.advance(1);
    expect(w.started[0]?.turn).toMatchObject({
      lane: talkLane,
      policy: { aggregationWindowMs: 300 },
    });

    await w.dm(OWNER, 'hello');
    await w.advance(3999);
    expect(w.started).toHaveLength(1);
    await w.advance(1);
    expect(w.started[1]?.turn.lane).toBe(dmLane(OWNER));
  });

  it('turns over the sense rate are kept as context only', async () => {
    const w = world({ sources: { web_talk: { rate_per_minute: 1 } }, runMs: 10 });
    await webTalk(w, 'one');
    await w.advance(400);
    await webTalk(w, 'two');
    await w.advance(400);
    expect(w.started.map((r) => r.turn.respond)).toEqual([true, false]);
    expect(w.notices.some((n) => n.type === 'rate_limited')).toBe(true);
  });
});

describe('the percept bus', () => {
  it('every message and presence change reaches the bus normalized', async () => {
    const seen: Percept[] = [];
    const bus = createPerceptBus();
    bus.subscribe((p) => seen.push(p));
    const w = world({ percepts: bus });
    await webTalk(w, 'szia');
    await w.publish({
      kind: 'presence',
      source: 'discord_voice',
      channel: 'discord:voice:1',
      person: OWNER,
      addressed: false,
      visibility: privateTo(OWNER.id),
      meta: { action: 'voice_join' },
    });
    expect(seen).toMatchObject([
      {
        source: 'web_talk',
        lane: talkLane,
        personId: OWNER.id,
        identity: 'session',
        modality: 'text',
        text: 'szia',
        audience: privateTo(OWNER.id),
      },
      { source: 'voice', modality: 'presence', text: 'voice_join', identity: 'platform' },
    ]);
  });

  it('a sense adapter plugs in and emits into the same bus; a failing subscriber stops nobody', async () => {
    const errors: unknown[] = [];
    const bus = createPerceptBus((e) => errors.push(e));
    const seen: string[] = [];
    bus.subscribe(() => {
      throw new Error('boom');
    });
    bus.subscribe((p) => seen.push(p.text));
    const sense: SenseAdapter = {
      source: 'twitch_chat',
      start: (emit) => {
        emit({
          id: 'x',
          source: 'twitch_chat',
          lane: 'twitch:chan',
          personId: null,
          identity: 'platform',
          modality: 'text',
          latencyClass: 'conversational',
          final: true,
          text: 'hi chat',
          refs: [],
          audience: { kind: 'public' },
          at: '2026-12-11T10:00:00.000Z',
        });
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    await bus.attach(sense);
    expect(seen).toEqual(['hi chat']);
    expect(errors).toHaveLength(1);
    expect(bus.senses()).toEqual(['twitch_chat']);
  });
});

const meta = { runId: 'r1', audience: privateTo(OWNER.id) };

describe('streaming replies', () => {
  const streamingAct = (): ActAdapter & { got: ReplyDelta[] } => {
    const got: ReplyDelta[] = [];
    return {
      target: 'talk',
      got,
      async send(a) {
        let said = '';
        for await (const d of a.stream ?? textStream(a.text ?? '')) {
          got.push(d);
          if (d.type === 'text') said += d.text;
        }
        return ok({ messageId: 'm1', deliveredText: said });
      },
    };
  };

  it('a turn in a lane with an act adapter gets a reply channel; the fallback sends one text', async () => {
    const act = streamingAct();
    const finished: { messageId?: string; deliveredText?: string }[] = [];
    const w = world({ acts: [act], onTurnFinished: (_t, o) => finished.push(o) });
    await webTalk(w, 'szia');
    await w.advance(300);
    const turn = w.started[0]?.turn;
    expect(turn?.reply).toBeDefined();
    const r = await turn?.reply?.deliverText('hello there', meta, 'happy');
    expect(r).toEqual({
      ok: true,
      value: { messageId: 'm1', deliveredText: 'hello there', interrupted: false },
    });
    if (turn) turn.delivered = { messageId: 'm1', text: 'hello there' };
    w.started[0]?.finish({ status: 'replied' });
    await w.advance(0);
    expect(finished[0]).toMatchObject({ messageId: 'm1', deliveredText: 'hello there' });
    expect(act.got[0]).toEqual({ type: 'mood', mood: 'happy', intensity: 1 });
  });

  it('interrupt(lane) cuts the stream: only the delivered part counts as said', async () => {
    const act = streamingAct();
    const w = world({ acts: [act] });
    await webTalk(w, 'szia');
    await w.advance(300);
    const turn = w.started[0]?.turn;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const orch = w.orchestrator;
    async function* reply(): AsyncIterable<ReplyDelta> {
      yield { type: 'text', text: 'First clause. ' };
      await gate;
      yield { type: 'text', text: 'Second clause.' };
    }
    const pending = turn?.reply?.deliver(reply(), meta);
    await w.advance(0);
    expect(orch.interrupt(talkLane)).toBe(true);
    release();
    const r = await pending;
    expect(r).toEqual({
      ok: true,
      value: { messageId: 'm1', deliveredText: 'First clause. ', interrupted: true },
    });
    expect(act.got.at(-1)).toEqual({ type: 'control', value: 'interrupt' });
    expect(orch.interrupt('talk:nobody')).toBe(false);
  });

  it('collectReply stops at an interrupt delta', async () => {
    async function* s(): AsyncIterable<ReplyDelta> {
      yield { type: 'text', text: 'a' };
      yield { type: 'control', value: 'interrupt' };
      yield { type: 'text', text: 'b' };
    }
    expect(await collectReply(s())).toEqual({ text: 'a', interrupted: true });
  });

  it('the act adapter gets who the reply is for', async () => {
    const seen: unknown[] = [];
    const act: ActAdapter = {
      target: 'talk',
      send(a) {
        seen.push({ lane: a.lane, runId: a.runId, audience: a.audience });
        return Promise.resolve(ok({ messageId: '', deliveredText: '' }));
      },
    };
    const w = world({ acts: [act] });
    await webTalk(w, 'szia');
    await w.advance(300);
    await w.started[0]?.turn.reply?.deliverText('x', meta);
    expect(seen).toEqual([{ lane: talkLane, runId: 'r1', audience: privateTo(OWNER.id) }]);
  });
});

describe('clause gate', () => {
  async function* from(...ds: ReplyDelta[]): AsyncIterable<ReplyDelta> {
    for (const d of ds) yield await Promise.resolve(d);
  }
  const read = async (s: AsyncIterable<ReplyDelta>): Promise<ReplyDelta[]> => {
    const out: ReplyDelta[] = [];
    for await (const d of s) out.push(d);
    return out;
  };

  it('passes whole clauses after their check; the check sees everything said so far', async () => {
    const said: string[] = [];
    const out = await read(
      gateClauses(
        from(
          { type: 'mood', mood: 'happy', intensity: 1 },
          { type: 'text', text: 'Hello th' },
          { type: 'text', text: 'ere. How are' },
          { type: 'text', text: ' you?' },
          { type: 'control', value: 'end' },
        ),
        (all) => {
          said.push(all);
          return Promise.resolve({ ok: true });
        },
      ),
    );
    expect(out).toEqual([
      { type: 'mood', mood: 'happy', intensity: 1 },
      { type: 'text', text: 'Hello there. ' },
      { type: 'text', text: 'How are you?' },
      { type: 'control', value: 'end' },
    ]);
    expect(said).toEqual(['Hello there. ', 'Hello there. How are you?']);
  });

  it('a failing clause never leaves: the stream ends with an interrupt and the reason', async () => {
    const stops: string[] = [];
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'Fine. The secret word is ' },
          { type: 'text', text: 'canary. More.' },
          { type: 'control', value: 'end' },
        ),
        (_all, clause) =>
          Promise.resolve(
            clause.includes('canary') ? { ok: false, reason: 'guard' } : { ok: true },
          ),
        (r) => stops.push(r),
      ),
    );
    expect(out).toEqual([
      { type: 'text', text: 'Fine. ' },
      { type: 'control', value: 'interrupt' },
    ]);
    expect(stops).toEqual(['guard']);
  });

  it('checks run as a pipeline: the next clause is checked while an earlier check waits, order is kept', async () => {
    const started: string[] = [];
    const release = new Map<string, (v: { ok: true } | { ok: false; reason: string }) => void>();
    const gated = gateClauses(
      from(
        { type: 'text', text: 'One. Two. ' },
        { type: 'text', text: 'Three.' },
        { type: 'control', value: 'end' },
      ),
      (_all, clause) =>
        new Promise((resolve) => {
          started.push(clause.trim());
          release.set(clause.trim(), resolve);
        }),
    );
    const out: ReplyDelta[] = [];
    const done = (async () => {
      for await (const d of gated) out.push(d);
    })();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // All three checks started although the first has not answered.
    expect(started).toEqual(['One.', 'Two.', 'Three.']);
    release.get('Three.')?.({ ok: true });
    release.get('Two.')?.({ ok: true });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(out).toEqual([]); // nothing leaves before the first clause passed
    release.get('One.')?.({ ok: true });
    await done;
    expect(out).toEqual([
      { type: 'text', text: 'One. ' },
      { type: 'text', text: 'Two. ' },
      { type: 'text', text: 'Three.' },
      { type: 'control', value: 'end' },
    ]);
  });

  it('a later clause that passed first never leaves when an earlier one fails', async () => {
    const release = new Map<string, (v: { ok: true } | { ok: false; reason: string }) => void>();
    const gated = gateClauses(
      from({ type: 'text', text: 'Bad one. Fine two.' }, { type: 'control', value: 'end' }),
      (_all, clause) =>
        new Promise((resolve) => {
          release.set(clause.trim(), resolve);
        }),
    );
    const out: ReplyDelta[] = [];
    const done = (async () => {
      for await (const d of gated) out.push(d);
    })();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    release.get('Fine two.')?.({ ok: true });
    release.get('Bad one.')?.({ ok: false, reason: 'guard' });
    await done;
    expect(out).toEqual([{ type: 'control', value: 'interrupt' }]);
  });

  it('the first piece may end at a comma once long enough; later pieces end at sentence marks; every piece is checked', async () => {
    const checked: string[] = [];
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'Oh, hi. ' },
          { type: 'text', text: 'Well, I was just thinking about it, honestly, ' },
          { type: 'text', text: 'and then, out of nowhere, it hit me. Yes, really.' },
          { type: 'control', value: 'end' },
        ),
        (all, clause) => {
          checked.push(clause);
          expect(all.endsWith(clause)).toBe(true);
          return Promise.resolve({ ok: true });
        },
        undefined,
        { firstChunkMinChars: 12 },
      ),
    );
    // "Oh, " is shorter than the minimum, so the sentence end comes first.
    expect(out).toEqual([
      { type: 'text', text: 'Oh, hi. ' },
      {
        type: 'text',
        text: 'Well, I was just thinking about it, honestly, and then, out of nowhere, it hit me. ',
      },
      { type: 'text', text: 'Yes, really.' },
      { type: 'control', value: 'end' },
    ]);
    expect(checked).toEqual(out.flatMap((d) => (d.type === 'text' ? [d.text] : [])));
  });

  it('a first piece cut at a comma goes out (after its check) before the sentence is finished', async () => {
    const checked: string[] = [];
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'Well, I was just thinking about it, ' },
          { type: 'text', text: 'honestly, and it hit me. Then, later, more.' },
          { type: 'control', value: 'end' },
        ),
        (_all, clause) => {
          checked.push(clause);
          return Promise.resolve({ ok: true });
        },
        undefined,
        { firstChunkMinChars: 20 },
      ),
    );
    expect(out).toEqual([
      { type: 'text', text: 'Well, I was just thinking about it, ' },
      { type: 'text', text: 'honestly, and it hit me. ' },
      { type: 'text', text: 'Then, later, more.' },
      { type: 'control', value: 'end' },
    ]);
    expect(checked).toEqual([
      'Well, I was just thinking about it, ',
      'honestly, and it hit me. ',
      'Then, later, more.',
    ]);
  });

  it('a failing early first piece says nothing', async () => {
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'The secret word is canary, ' },
          { type: 'text', text: 'you know. Fine.' },
          { type: 'control', value: 'end' },
        ),
        (_all, clause) =>
          Promise.resolve(
            clause.includes('canary') ? { ok: false, reason: 'guard' } : { ok: true },
          ),
        undefined,
        { firstChunkMinChars: 10 },
      ),
    );
    expect(out).toEqual([{ type: 'control', value: 'interrupt' }]);
  });

  it('without the option a comma never ends a piece', async () => {
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'Well, I was just thinking about it, honestly. ' },
          { type: 'control', value: 'end' },
        ),
        () => Promise.resolve({ ok: true }),
      ),
    );
    expect(out[0]).toEqual({
      type: 'text',
      text: 'Well, I was just thinking about it, honestly. ',
    });
  });

  it('a writer that starts over drops what is held; what is out stays said', async () => {
    const out = await read(
      gateClauses(
        from(
          { type: 'text', text: 'One. half a cla' },
          { type: 'control', value: 'interrupt' },
          { type: 'text', text: 'Two.' },
        ),
        () => Promise.resolve({ ok: true }),
      ),
    );
    expect(out).toEqual([
      { type: 'text', text: 'One. ' },
      { type: 'text', text: 'Two.' },
      { type: 'control', value: 'end' },
    ]);
  });
});

describe('act routing', () => {
  const act = (target: string): ActAdapter => ({
    target,
    send: () => Promise.resolve(ok({ messageId: '', deliveredText: '' })),
  });
  const acts = new Map(
    [act('discord'), act('discord:voice'), act('web')].map((a) => [a.target, a]),
  );

  it('a two-part prefix wins when an act serves it, else the first part', () => {
    expect(actFor(acts, 'discord:voice:1:2')?.target).toBe('discord:voice');
    expect(actFor(acts, 'discord:dm:7')?.target).toBe('discord');
    expect(actFor(acts, 'discord:123')?.target).toBe('discord');
    expect(actFor(acts, 'web:talk:discord:7')?.target).toBe('web');
    expect(actFor(acts, 'twitch:chan')).toBeUndefined();
  });

  it('the act gets the lane interrupt; one that fires after the stream ended still counts', async () => {
    const lane = new AbortController();
    let seen: AbortSignal | undefined;
    const speaking: ActAdapter = {
      target: 'discord:voice',
      async send(a) {
        seen = a.signal;
        await collectReply(a.stream ?? textStream(''));
        lane.abort();
        return ok({ messageId: '', deliveredText: 'Hi.' });
      },
    };
    const r = await createReplyChannel(speaking, 'discord:voice:1', lane.signal).deliverText(
      'Hi.',
      {
        runId: 'r',
        audience: privateTo(OWNER.id),
      },
    );
    expect(seen).toBe(lane.signal);
    expect(r.ok && r.value.interrupted).toBe(true);
  });
});
