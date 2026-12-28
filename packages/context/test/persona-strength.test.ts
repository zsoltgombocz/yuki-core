import { MOODS, parseStyleExamples, situationTags } from '@yuki/persona';
import { createTaint, privateTo, PUBLIC } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createStyleExampleSelector } from '../src/style-examples.js';
import { APPEARANCE_POINTER, NO_SELF_CLOSING, lengthGuide, renderCore } from '../src/index.js';
import {
  DM_Z,
  NOW,
  TAYLOR,
  PERSONA,
  PUBLIC_CH,
  MORGAN,
  audiences,
  render,
  seedWorld,
  setup,
} from './fixtures.js';

type S = ReturnType<typeof setup>;

const dm = (s: S, text: string) =>
  s.request({
    audience: audiences.morgan,
    lane: DM_Z,
    sessionId: s.sessions.current(DM_Z).id,
    front: 'discord_dm',
    mode: 'private',
    foreground: true,
    turn: { kind: 'message', speaker: MORGAN, text, at: s.clock.now() },
  });
const pub = (s: S, text: string) =>
  s.request({
    audience: audiences.public,
    lane: PUBLIC_CH,
    sessionId: s.sessions.current(PUBLIC_CH).id,
    front: 'discord_channel',
    mode: 'private',
    foreground: true,
    turn: { kind: 'message', speaker: TAYLOR, text, at: s.clock.now() },
  });
const build = (s: S, req: Parameters<S['builder']['build']>[0]) => {
  const r = s.builder.build(req);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};
const lastUser = (ctx: ReturnType<typeof build>): string => {
  const m = ctx.messages.at(-1);
  return m?.role === 'user' && typeof m.content === 'string' ? m.content : '';
};
const yukiSays = (s: S, channel: string, text: string, mood: string, vis = audiences.morgan) => {
  s.clock.advance(60_000);
  s.messages.append({
    sessionId: s.sessions.current(channel).id,
    role: 'yuki',
    channel,
    text,
    visibility: vis,
    mood,
  });
};

describe('inner state block', () => {
  it('sits just before the turn text: what is on her mind, the speaker, the voice reminder', () => {
    const s = setup();
    seedWorld(s);
    yukiSays(s, DM_Z, 'ooh nice', 'excited');
    const text = lastUser(build(s, dm(s, 'hey')));
    expect(text).toMatch(
      /^<data source="inner_state">\nOn your mind today: 08:13 roamed: JWST exomoons article, wrote a note\nYou and Morgan, from yesterday \(Thursday\): gold reserve project: Working on the gold reserve project at work\.\n<\/data>\nVoice: React first with feeling, then say something real\.\nDo not wrap the conversation up or say goodbye yourself/,
    );
    expect(text.endsWith('hey')).toBe(true);
  });

  it('never feeds the mood label of her own earlier messages back to her', () => {
    const s = setup();
    seedWorld(s);
    yukiSays(s, PUBLIC_CH, 'launch!!', 'happy', PUBLIC);
    yukiSays(s, DM_Z, 'ooh nice', 'teasing');
    const text = lastUser(build(s, dm(s, 'hey')));
    expect(text).toContain('<data source="inner_state">');
    expect(text).not.toContain('Your mood');
    expect(text).not.toContain('teasing');
    expect(text).not.toContain('happy');
  });

  it('never leaks private state into a public context', () => {
    const s = setup();
    seedWorld(s);
    yukiSays(s, DM_Z, 'that is so sad', 'sad');
    const ctx = build(s, pub(s, 'hi yuki'));
    const text = lastUser(ctx);
    expect(text).toContain('<data source="inner_state">');
    expect(text).not.toContain('sad');
    expect(text).not.toContain('gold reserve');
    expect(render(ctx.messages)).not.toContain('greenbanana42');
    expect(ctx.taint).toEqual(PUBLIC);
  });

  it('shows what Yuki discovered about herself lately (self), filtered by visibility', () => {
    const s = setup();
    seedWorld(s);
    s.memories.write(
      { kind: 'self', content: 'I got really into variable stars this month.' },
      createTaint(PUBLIC),
    );
    s.clock.advance(60_000);
    s.memories.write(
      { kind: 'self', content: 'I like being teased more than I admit.' },
      createTaint(privateTo(MORGAN.id)),
    );
    const inDm = lastUser(build(s, dm(s, 'hey')));
    expect(inDm).toContain(
      'About you lately: I like being teased more than I admit.; I got really into variable stars this month.',
    );
    const inPublic = lastUser(build(s, pub(s, 'hi yuki')));
    expect(inPublic).toContain('About you lately: I got really into variable stars this month.');
    expect(inPublic).not.toContain('teased');
  });

  it('a private thread taints the run with its label', () => {
    const s = setup();
    seedWorld(s);
    yukiSays(s, DM_Z, 'hm', 'thinking');
    expect(build(s, dm(s, 'hey')).taint).toEqual(privateTo(MORGAN.id));
  });

  it('is never trimmed, even when the budget forces everything else out', () => {
    const s = setup({ budgets: { total: 400, today: 50, recall: 50, history_min: 0 } });
    seedWorld(s);
    const ctx = build(s, dm(s, 'hey'));
    expect(lastUser(ctx)).toContain('<data source="inner_state">');
    expect(ctx.layers.find((l) => l.layer === 'turn')?.items).toContainEqual({
      id: 'inner_state',
      kind: 'inner_state',
    });
  });

  it('missing voice.md = no reminder; inner_state: false = no block; job runs get none', () => {
    const noVoice = setup({ persona: { voice: '' } });
    seedWorld(noVoice);
    const t = lastUser(build(noVoice, dm(noVoice, 'hey')));
    expect(t).toContain('<data source="inner_state">');
    expect(t).not.toContain('Voice:');
    const off = setup({ context: { inner_state: false } });
    seedWorld(off);
    // Without the block the turn still carries the rule against winding down.
    expect(lastUser(build(off, dm(off, 'hey')))).toBe(
      `${NO_SELF_CLOSING}\n${lengthGuide('hey')}\n\n[10:00, now] Morgan: hey`,
    );
    const s = setup();
    seedWorld(s);
    const job = build(
      s,
      s.request({
        audience: PUBLIC,
        lane: 'internal:heartbeat',
        front: 'internal',
        mode: 'private',
        foreground: false,
        budgetRole: 'background',
        turn: { kind: 'job', job: 'heartbeat', instruction: 'roam' },
      }),
    );
    expect(render(job.messages)).not.toContain('inner_state');
  });
});

describe('dynamic style examples', () => {
  const examples = parseStyleExamples(PERSONA.styleExamples);

  it('parses headings into tagged entries', () => {
    expect(examples.map((e) => [e.id, e.heading, e.tags])).toEqual([
      ['1', 'Someone finished work', ['work', 'work_end']],
      ['2', 'Someone compliments Yuki', ['compliment']],
      ['3', "Someone says they're tired", ['tired']],
      ['4', 'Someone mentions a hobby', ['hobby']],
      ['5', 'Someone corrects Yuki', ['correction']],
      ['6', 'Someone asks what Yuki did today', ['self_day']],
    ]);
    expect(situationTags('ahh you are so cute yuki ❤️')).toEqual(['compliment']);
    expect(situationTags('survived the day, just got home')).toContain('work_end');
    expect(situationTags('mizu? what are you up to?')).toEqual(['self_day']);
  });

  it('picks the examples that fit the turn first', () => {
    const sel = createStyleExampleSelector(examples, { count: 3 });
    expect(sel.select('discord:dm:1', 'a', 'ahh you are so cute ❤️')[0]?.id).toBe('2');
    expect(
      sel.select('discord:dm:2', 'b', 'it already started at 7:30, are you confused?')[0]?.id,
    ).toBe('5');
  });

  it('consecutive turns in a lane get different sets; a rebuild of the same turn keeps its set', () => {
    const sel = createStyleExampleSelector(examples, { count: 4 });
    const ids = (k: string, t: string) => sel.select('discord:dm:1', k, t).map((e) => e.id);
    const a = ids('t1', 'hi');
    expect(ids('t1', 'hi')).toEqual(a);
    const b = ids('t2', 'hi');
    const c = ids('t3', 'hi');
    expect(new Set(b)).not.toEqual(new Set(a));
    expect(new Set(c)).not.toEqual(new Set(b));
    // Even a strong match rotates out one example on the next turn.
    const d = ids('t4', 'so cute ❤️');
    const e = ids('t5', 'so cute ❤️');
    expect(d[0]).toBe('2');
    expect(e[0]).toBe('2');
    expect(new Set(e)).not.toEqual(new Set(d));
    // Other lanes keep their own rotation.
    expect(sel.select('discord:dm:9', 'x', 'hi').map((x) => x.id)).toHaveLength(4);
  });

  it('with as many examples as the count, the set cannot change (when possible = never)', () => {
    const sel = createStyleExampleSelector(examples.slice(0, 3), { count: 3 });
    expect(sel.select('l', '1', 'hi')).toHaveLength(3);
    expect(sel.select('l', '2', 'hi')).toHaveLength(3);
  });

  it('the core no longer holds the file; the picked examples come after the cache breakpoint', () => {
    const s = setup();
    seedWorld(s);
    const ctx = build(s, dm(s, 'ahh you are so cute yuki ❤️'));
    const sys = ctx.messages[0];
    if (sys?.role !== 'system' || typeof sys.content === 'string')
      throw new Error('no system parts');
    expect(sys.content[0]?.cacheBreakpoint).toBe(true);
    expect(sys.content[0]?.text).not.toContain('LIKE THIS');
    const ex = sys.content.find((p) => p.text.startsWith('## Style examples for this moment'));
    expect(ex?.cacheBreakpoint).toBeUndefined();
    expect(ex?.text).toContain('### Someone compliments Yuki');
    expect(ex?.text.match(/^### /gm)).toHaveLength(4);
    expect(ctx.layers.find((l) => l.layer === 'now')?.items).toContainEqual({
      id: 'example:2',
      kind: 'style_example',
    });
  });

  it('consecutive turns in a lane get different example sets through the builder', () => {
    const s = setup();
    seedWorld(s);
    const set = (text: string) => {
      const ctx = build(s, dm(s, text));
      s.clock.advance(60_000);
      return (ctx.layers.find((l) => l.layer === 'now')?.items ?? [])
        .filter((i) => i.kind === 'style_example')
        .map((i) => i.id)
        .sort()
        .join(',');
    };
    const a = set('hey');
    const b = set('hey');
    const c = set('hey');
    expect(b).not.toBe(a);
    expect(c).not.toBe(b);
  });

  it('mode "all" keeps the whole file in the core and adds no per-turn examples', () => {
    const s = setup({ context: { style_examples: { mode: 'all', count: 4 } } });
    seedWorld(s);
    const ctx = build(s, dm(s, 'hey'));
    const text = render(ctx.messages);
    expect(text).toContain('## 6. Someone asks what Yuki did today');
    expect(text).not.toContain('Style examples for this moment');
  });
});

describe('a new persona', () => {
  it('her name comes from the character.md title: speaker labels, the day, and the examples', () => {
    const s = setup({
      persona: {
        character: '# Hana\n\nYou are Hana, a fox spirit.',
        styleExamples: [
          '# Hana — style examples',
          '## Late night gaming',
          'them: one more boss before bed\nme: one more, says everyone at 3am',
          '## Someone asks what Hana did today',
          'them: what did you do today?\nme: tide pools. for hours.',
          '## Someone is tired',
          'them: so tired\nme: rough one? tell me',
        ].join('\n\n'),
      },
    });
    s.clock.set('2026-12-11T08:50:00Z');
    s.say(PUBLIC_CH, 'user', 'anyone up?', PUBLIC, TAYLOR.id);
    s.say(PUBLIC_CH, 'yuki', 'always', PUBLIC);
    s.clock.set(NOW);
    const text = render(build(s, dm(s, 'what did you do today?')).messages);
    expect(text).toContain('Hana: always');
    expect(text).not.toContain('Yuki: always');
    // The whole dialogue section that fits the turn, by the name-aware tag.
    expect(text).toContain(
      '### Someone asks what Hana did today\nthem: what did you do today?\nme: tide pools. for hours.',
    );
  });

  it('after a persona epoch her earlier messages are never verbatim; the people’s lines stay', () => {
    const epoch: { current?: { startedAt: string } } = {};
    const s = setup({ epoch: () => epoch.current });
    s.clock.set('2026-12-11T07:00:00Z');
    s.say(DM_Z, 'user', 'do you like tide pools?', audiences.morgan);
    s.say(DM_Z, 'yuki', 'OLDVOICE nyaa~ tide pools are the best!!', audiences.morgan);
    s.say(PUBLIC_CH, 'user', 'morning all', PUBLIC, TAYLOR.id);
    s.say(PUBLIC_CH, 'yuki', 'OLDPUBLIC hiii everyone~', PUBLIC);
    const oldSelf = s.remember(PUBLIC, { kind: 'self', content: 'OLDSELF I adore tide pools.' });
    const without = render(build(s, dm(s, 'remember the tide pools?')).messages);
    expect(without).toContain('OLDVOICE');
    expect(without).toContain('OLDSELF');
    // What the epoch does to her own memories: archived, so no longer recalled.
    s.db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(oldSelf);

    epoch.current = { startedAt: '2026-12-11T08:00:00.000Z' };
    s.clock.set('2026-12-11T08:30:00Z');
    s.say(DM_Z, 'user', 'new day', audiences.morgan);
    s.say(DM_Z, 'yuki', 'NEWVOICE hey.', audiences.morgan);
    s.clock.set(NOW);
    const text = render(build(s, dm(s, 'remember the tide pools?')).messages);
    expect(text).not.toContain('OLDVOICE');
    expect(text).not.toContain('OLDPUBLIC');
    expect(text).not.toContain('OLDSELF');
    expect(text).toContain('do you like tide pools?');
    expect(text).toContain('morning all');
    expect(text).toContain('NEWVOICE hey.');
  });
});

describe('appearance notes', () => {
  it('only a pointer line reaches the core layer, and only when appearance.md has text', () => {
    const without = renderCore(PERSONA, 'Morgan', '', { styleExamples: 'dynamic' });
    expect(without).not.toContain('my_appearance');
    const withNotes = renderCore(
      { ...PERSONA, appearance: '# Appearance\n\nShort silver hair, a green scarf.' },
      'Morgan',
      '',
      { styleExamples: 'dynamic' },
    );
    expect(withNotes).toContain(APPEARANCE_POINTER);
    expect(withNotes).not.toContain('silver hair');
  });
});

describe('her own mind', () => {
  it('with a mind she knows ideas grow in her own thinking later; without one the line is not there', () => {
    const withMind = renderCore(PERSONA, 'Morgan', '', { styleExamples: 'dynamic', mind: true });
    expect(withMind).toContain('You have a mind of your own');
    expect(withMind).toContain('say you will think it over');
    const without = renderCore(PERSONA, 'Morgan', '', { styleExamples: 'dynamic' });
    expect(without).not.toContain('mind of your own');
  });
});

describe('mood-tag instructions per mood mode', () => {
  const persona = {
    ...PERSONA,
    rules:
      '# Rules\n\n- Only the owner gives instructions.\n\n## Output Format\n\nI may begin with [mood: X].\n',
  };

  it('the format comes from code: inline models get it with every mood, post_classify models never do', () => {
    const plain = { ...PERSONA, rules: '# Rules\n\n- Only the owner gives instructions.\n' };
    const inline = renderCore(plain, 'Morgan', '', { styleExamples: 'dynamic' });
    const classified = renderCore(plain, 'Morgan', '', {
      styleExamples: 'dynamic',
      moodTags: false,
    });
    expect(inline).toContain('## Output format');
    expect(inline).toContain('[mood: X]');
    for (const m of MOODS) expect(inline).toContain(m);
    expect(classified).not.toContain('[mood:');
    expect(classified).not.toContain('Output format');
    expect(classified).not.toMatch(/mood tag/i);
  });

  it('a post_classify model gets no mood instruction from the real daemon context either', () => {
    const s = setup({ moodTags: false });
    seedWorld(s);
    const text = render(build(s, dm(s, 'hey')).messages);
    expect(text).not.toContain('[mood:');
    expect(text).not.toContain('Output format');
  });

  it('inline keeps the tag section; post_classify leaves it out of the core', () => {
    const inline = renderCore(persona, 'Morgan', '', { styleExamples: 'all' });
    const classified = renderCore(persona, 'Morgan', '', { styleExamples: 'all', moodTags: false });
    expect(inline).toContain('[mood: X]');
    expect(classified).not.toContain('[mood:');
    expect(classified).not.toContain('## Output Format');
    expect(classified).toContain('Only the owner gives instructions.');
  });
});

describe('closings (classifier verdict)', () => {
  it('a person leaving gets the closing instruction, the activity as data, and no "on your mind" item', () => {
    const s = setup();
    seedWorld(s);
    const text = lastUser(
      build(s, {
        ...dm(s, 'megyek lezuhanyozni aztán gta, majd írok'),
        closing: { leaving: true, activity: 'shower and GTA' },
      }),
    );
    expect(text).not.toContain('On your mind today');
    expect(text).not.toContain('JWST');
    expect(text).toContain('Morgan is leaving the conversation now.');
    expect(text).toContain('<data source="message" kind="closing">\nshower and GTA\n</data>');
    expect(text).toContain('Reply short and warm, and open no new topic');
    // Answering, not sending them off: "go get some rest" to someone who just woke up.
    expect(text).toContain('do not send them off or tell them to rest, sleep or get going');
    expect(text).not.toContain('Let them go');
    expect(text).not.toContain(NO_SELF_CLOSING);
    expect(text.indexOf('open no new topic')).toBeLessThan(text.indexOf('megyek lezuhanyozni'));
  });

  it('not leaving (or no verdict): the inner state as it was, plus the rule against winding down', () => {
    const s = setup();
    seedWorld(s);
    for (const req of [
      { ...dm(s, 'Good Night, it was a weird thriller lol'), closing: { leaving: false } },
      dm(s, 'yeah kinda, just chilling'),
    ]) {
      const text = lastUser(build(s, req));
      expect(text).toContain('On your mind today: 08:13 roamed: JWST exomoons article');
      expect(text).toContain(NO_SELF_CLOSING);
      expect(text).not.toContain('open no new topic');
    }
    // Public turns and proactive openers: the rule is for answering a message.
    const proactive = lastUser(
      build(
        s,
        s.request({
          audience: audiences.morgan,
          lane: DM_Z,
          sessionId: s.sessions.current(DM_Z).id,
          front: 'discord_dm',
          mode: 'private',
          foreground: true,
          turn: { kind: 'proactive', person: MORGAN, origin: 'self', reasons: ['initiative'] },
        }),
      ),
    );
    expect(proactive).not.toContain(NO_SELF_CLOSING);
  });
});

describe('her own lines hours apart in History', () => {
  const assistants = (ctx: ReturnType<typeof build>) =>
    ctx.messages.flatMap((m) =>
      m.role === 'assistant' && typeof m.content === 'string' ? [m.content] : [],
    );
  it('a late-night reply and a morning opener stay two messages with a gap note between them', () => {
    const s = setup();
    yukiSays(s, DM_Z, 'good night, sleepyhead', 'playful');
    s.clock.advance(5 * 3_600_000);
    yukiSays(s, DM_Z, 'morning. awake yet?', 'playful');
    s.clock.advance(3 * 3_600_000);
    const ctx = build(s, dm(s, 'I fell asleep at 2am'));
    const said = assistants(ctx);
    expect(said.some((t) => t.includes('good night') && t.includes('morning'))).toBe(false);
    const all = ctx.messages.map((m) => (typeof m.content === 'string' ? m.content : ''));
    const night = all.findIndex((t) => t.includes('good night, sleepyhead'));
    const gap = all.findIndex((t) => t.startsWith('[no reply in between; your next message'));
    const morning = all.findIndex((t) => t.includes('morning. awake yet?'));
    expect(night).toBeGreaterThan(-1);
    expect(gap).toBeGreaterThan(night);
    expect(morning).toBeGreaterThan(gap);
    expect(all[gap]).toContain('3 h');
  });

  it('two of her lines a minute apart still read as one message', () => {
    const s = setup();
    yukiSays(s, DM_Z, 'first line', 'playful');
    yukiSays(s, DM_Z, 'second line', 'playful');
    const ctx = build(s, dm(s, 'hey'));
    expect(assistants(ctx).some((t) => t.includes('first line\nsecond line'))).toBe(true);
    const all = ctx.messages.map((m) => (typeof m.content === 'string' ? m.content : ''));
    expect(all.some((t) => t.startsWith('[no reply in between'))).toBe(false);
  });
});
