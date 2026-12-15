import { PUBLIC, createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { DM_J, DM_Z, TAYLOR, PUBLIC_CH, MORGAN, audiences, render, setup } from './fixtures.js';

const PRIV_CH = 'discord:ch:777777777777';

function build(s: ReturnType<typeof setup>, req: Parameters<typeof s.builder.build>[0]) {
  const r = s.builder.build(req);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

function ask(
  s: ReturnType<typeof setup>,
  lane: string,
  text: string,
  who = MORGAN,
  audience = audiences.morgan,
) {
  return s.request({
    audience,
    lane,
    sessionId: s.sessions.current(lane).id,
    front: lane.includes(':dm:') ? 'discord_dm' : 'discord_channel',
    mode: 'private',
    foreground: true,
    turn: { kind: 'message', speaker: who, text, at: s.clock.now() },
  });
}

function todayBlock(text: string): string {
  const m = /## Today\n<data[^>]*>\n([\s\S]*?)\n<\/data>/.exec(text);
  return m?.[1] ?? '';
}

describe('unified Today', () => {
  it('a public conversation shows up when the owner asks about it in a private channel', () => {
    const s = setup();
    s.clock.set('2026-12-11T09:00:00Z');
    s.say(PUBLIC_CH, 'user', 'the new Hollywood Undead album drops friday', PUBLIC, MORGAN.id);
    s.say(PUBLIC_CH, 'yuki', 'ooh, finally! any single out yet?', PUBLIC);
    s.say(PUBLIC_CH, 'user', 'yes, it is called Hourglass', PUBLIC, TAYLOR.id);
    s.clock.set('2026-12-11T09:10:00Z');
    const ctx = build(
      s,
      ask(s, PRIV_CH, 'can you recall what we talked about on the other channel?'),
    );
    const today = todayBlock(render(ctx.messages));
    expect(today).toContain(
      'discord #general (public) Morgan: the new Hollywood Undead album drops friday',
    );
    expect(today).toContain('Yuki: ooh, finally! any single out yet?');
    expect(today).toContain('Taylor: yes, it is called Hourglass');
    expect(ctx.taint).toEqual(privateTo(MORGAN.id));
  });

  it("a private DM never appears in a public lane's Today", () => {
    const s = setup();
    s.say(DM_Z, 'user', 'my bank pin is greenbanana42', privateTo(MORGAN.id), MORGAN.id);
    s.say(DM_J, 'user', 'taylor secret plans', privateTo(TAYLOR.id), TAYLOR.id);
    s.remember(privateTo(MORGAN.id), { kind: 'today', content: '09:00 helped Morgan privately' });
    s.dayEvents.record({
      kind: 'delivery_held',
      channel: PUBLIC_CH,
      personId: null,
      text: 'a reply was held',
      visibility: privateTo(MORGAN.id),
    });
    const ctx = build(s, ask(s, PUBLIC_CH, 'hi all', MORGAN, audiences.public));
    const text = render(ctx.messages);
    for (const secret of ['greenbanana42', 'taylor secret', 'helped Morgan privately', 'was held'])
      expect(text).not.toContain(secret);
    expect(ctx.taint).toEqual(PUBLIC);
  });

  it('never duplicates History in Today, and Today is chronological with priorities', () => {
    const s = setup();
    s.say(DM_Z, 'user', 'dm line one', privateTo(MORGAN.id), MORGAN.id);
    s.say(PUBLIC_CH, 'user', 'channel line', PUBLIC, TAYLOR.id);
    s.say(DM_Z, 'yuki', 'dm line two', privateTo(MORGAN.id));
    const ctx = build(s, ask(s, DM_Z, 'next'));
    const today = todayBlock(render(ctx.messages));
    expect(today).toContain('channel line');
    expect(today).not.toContain('dm line');
    for (const id of ctx.included.messageIds)
      expect(ctx.included.todayMessageIds).not.toContain(id);
    expect(ctx.included.messageIds).toHaveLength(2);
  });

  it('shows Yuki’s own day and notable events', () => {
    const s = setup();
    s.remember(PUBLIC, { kind: 'today', content: '09:30 read about comet tails' });
    s.dayEvents.record({
      kind: 'reminder_fired',
      channel: DM_Z,
      personId: MORGAN.id,
      text: 'reminder for Morgan fired: stretch',
      visibility: privateTo(MORGAN.id),
    });
    const today = todayBlock(render(build(s, ask(s, DM_Z, 'hey')).messages));
    expect(today).toMatch(/09:30 \[own\] read about comet tails/);
    expect(today).toMatch(/\[event\] reminder for Morgan fired: stretch/);
  });

  it('closed segments appear as summaries, the open segment verbatim', () => {
    const s = setup();
    for (let i = 0; i < 9; i++)
      s.say(PUBLIC_CH, 'user', `old comet chatter ${String(i)}`, PUBLIC, TAYLOR.id);
    const seg = s.segments.close(s.sessions.current(PUBLIC_CH).id, { minToSummarize: 8 });
    const mem = s.memories.write(
      { kind: 'segment', content: 'Taylor talked about comets nine times.' },
      createTaint(PUBLIC),
    );
    if (!seg || !mem.ok) throw new Error('seed');
    s.segments.markSummarized(seg.id, mem.value.id);
    s.say(PUBLIC_CH, 'user', 'fresh line', PUBLIC, TAYLOR.id);
    const today = todayBlock(render(build(s, ask(s, DM_Z, 'what happened?')).messages));
    expect(today).toContain('[summary] Taylor talked about comets nine times.');
    expect(today).not.toContain('old comet chatter');
    expect(today).toContain('Taylor: fresh line');
  });

  it('keeps the lanes the speaker took part in when the budget is tight', () => {
    const s = setup({ budgets: { today: 200 } });
    s.say(PUBLIC_CH, 'user', 'morgan was here earlier', PUBLIC, MORGAN.id);
    for (let i = 0; i < 20; i++)
      s.say(
        'discord:ch:888',
        'user',
        `unrelated chatter number ${String(i)} ${'x'.repeat(40)}`,
        PUBLIC,
        TAYLOR.id,
      );
    const today = todayBlock(render(build(s, ask(s, DM_Z, 'hi')).messages));
    expect(today).toContain('morgan was here earlier');
    expect(today).toContain('unrelated chatter number 19');
    expect(today).not.toContain('unrelated chatter number 0 ');
  });
});

describe('packing order: Recall, then Today, then History', () => {
  it('drops Recall before Today and Today before History', () => {
    const base = setup();
    const seed = (s: ReturnType<typeof setup>) => {
      for (let i = 0; i < 6; i++)
        s.remember(PUBLIC, {
          kind: 'note',
          content: `comet note ${String(i)} ${'tail '.repeat(30)}`,
        });
      for (let i = 0; i < 6; i++)
        s.say(
          PUBLIC_CH,
          'user',
          `channel comet ${String(i)} ${'dust '.repeat(30)}`,
          PUBLIC,
          TAYLOR.id,
        );
      for (let i = 0; i < 6; i++)
        s.say(
          DM_Z,
          i % 2 ? 'yuki' : 'user',
          `dm comet ${String(i)} ${'ion '.repeat(30)}`,
          privateTo(MORGAN.id),
          MORGAN.id,
        );
    };
    seed(base);
    const full = build(base, ask(base, DM_Z, 'comets'));
    expect(full.dropped).toEqual({ recall: 0, today: 0, history: 0 });
    const fixed = full.tokens.core + full.tokens.now + full.tokens.person + full.tokens.turn;

    const a = setup({
      budgets: { total: fixed + full.tokens.today + full.tokens.history + 50, history_min: 100 },
    });
    seed(a);
    const ra = build(a, ask(a, DM_Z, 'comets'));
    expect(ra.dropped.recall).toBeGreaterThan(0);
    expect([ra.dropped.today, ra.dropped.history]).toEqual([0, 0]);

    const b = setup({ budgets: { total: fixed + full.tokens.history + 50, history_min: 100 } });
    seed(b);
    const rb = build(b, ask(b, DM_Z, 'comets'));
    expect(rb.included.recallIds).toEqual([]);
    expect(rb.dropped.today).toBeGreaterThan(0);
    expect(rb.dropped.history).toBe(0);
  });

  it('a session over its budget shows closed segments as summaries before dropping turns', () => {
    const s = setup({ budgets: { total: 6000, history_min: 300, today: 100, recall: 100 } });
    for (let i = 0; i < 40; i++)
      s.say(
        DM_Z,
        i % 2 ? 'yuki' : 'user',
        `long line ${String(i)} ${'blah '.repeat(90)}`,
        privateTo(MORGAN.id),
        MORGAN.id,
      );
    const seg = s.segments.close(s.sessions.current(DM_Z).id, { max: 30, minToSummarize: 8 });
    const mem = s.memories.write(
      { kind: 'segment', content: 'Morgan and Yuki went over the long lines 0 to 29.' },
      createTaint(privateTo(MORGAN.id)),
    );
    if (!seg || !mem.ok) throw new Error('seed');
    s.segments.markSummarized(seg.id, mem.value.id);
    const ctx = build(s, ask(s, DM_Z, 'continue'));
    const text = render(ctx.messages);
    expect(ctx.included.historySegmentIds).toEqual([seg.id]);
    expect(text).toContain('## Earlier in this conversation (summaries)');
    expect(text).toContain('went over the long lines 0 to 29');
    expect(text).not.toContain('long line 3 ');
    expect(text).toContain('long line 39');
    expect(ctx.tokens.total).toBeLessThanOrEqual(6000);
  });
});

describe('message recall scope', () => {
  it('finds what the speaker said elsewhere, with surroundings, never Yuki as the hit', () => {
    const s = setup();
    s.clock.set('2026-12-09T10:00:00Z');
    s.say('discord:ch:444', 'user', 'warm up', PUBLIC, TAYLOR.id);
    s.say('discord:ch:444', 'user', 'my favourite telescope is the Dobsonian', PUBLIC, MORGAN.id);
    s.say('discord:ch:444', 'yuki', 'a Dobsonian telescope is a great pick', PUBLIC);
    s.say('discord:ch:555', 'user', 'Taylor alone: Dobsonian telescope talk', PUBLIC, TAYLOR.id);
    s.clock.set('2026-12-11T09:00:00Z');
    const ctx = build(s, ask(s, DM_Z, 'which telescope did I say I like? Dobsonian?'));
    const text = render(ctx.messages);
    expect(ctx.included.recallMessageIds).toHaveLength(1);
    expect(text).toContain('<data source="message"');
    expect(text).toContain('my favourite telescope is the Dobsonian');
    expect(text).toContain('Taylor: warm up'); // surrounding context
    expect(text).not.toContain('Taylor alone'); // a session the speaker never took part in
  });

  it('respects the audience and the live window', () => {
    const s = setup();
    s.clock.set('2026-12-09T10:00:00Z');
    s.say(DM_J, 'user', 'Taylor private: the Dobsonian is mine', privateTo(TAYLOR.id), TAYLOR.id);
    s.clock.set('2026-12-11T09:00:00Z');
    s.say(DM_Z, 'user', 'I like the Dobsonian telescope', privateTo(MORGAN.id), MORGAN.id);
    const ctx = build(s, ask(s, DM_Z, 'Dobsonian telescope?'));
    expect(ctx.included.recallMessageIds).toEqual([]); // the only own hit is in History already
    const pub = build(s, ask(s, PUBLIC_CH, 'Dobsonian telescope?', TAYLOR, audiences.public));
    expect(render(pub.messages)).not.toContain('Taylor private');
  });
});
