import { describe, expect, it } from 'vitest';
import { PUBLIC, privateTo, type Audience } from '@yuki/memory';
import type { LlmMessage, TextPart } from '@yuki/llm';
import { STATE_CHAT_BUDGETS, type ContextRequest, type MindNodeView } from '../src/index.js';
import { DM_Z, MORGAN, PUBLIC_CH, TAYLOR, seedWorld, setup } from './fixtures.js';
import { node, stubMind } from './mind-stub.js';

const forMorgan = privateTo(MORGAN.id);

function world(): MindNodeView[] {
  return [
    node({
      id: 'c1',
      type: 'commitment',
      title: 'make a list of X username ideas',
      status: 'fulfilled',
      visibility: forMorgan,
      people: [{ personId: MORGAN.id, role: 'owed_to' }],
    }),
    node({
      id: 'd1',
      type: 'deliverable',
      title: 'X username ideas',
      body: '1. yuki\n2. yuki_ct2',
      status: 'ready',
      visibility: forMorgan,
      people: [{ personId: MORGAN.id, role: 'owed_to' }],
      createdAt: '2026-12-11T05:00:00Z',
      data: { commitmentId: 'c1' },
    }),
    node({
      id: 'imp',
      type: 'impression',
      title: 'Morgan',
      body: 'My owner. Bad at 3D work, keeps trying anyway.',
      visibility: forMorgan,
      people: [{ personId: MORGAN.id, role: 'about' }],
    }),
    node({
      id: 'secret',
      type: 'situation',
      title: 'CANARY-MIND private plan',
      status: 'ongoing',
      visibility: forMorgan,
      people: [{ personId: TAYLOR.id, role: 'about' }],
    }),
  ];
}

function systemText(messages: LlmMessage[]): TextPart[] {
  const sys = messages[0];
  if (sys?.role !== 'system' || typeof sys.content === 'string') throw new Error('no system');
  return sys.content;
}

function lastUser(messages: LlmMessage[]): string {
  const m = messages.at(-1);
  if (m?.role !== 'user') throw new Error('last is not user');
  return typeof m.content === 'string'
    ? m.content
    : m.content.map((p) => (p.type === 'text' ? p.text : '[img]')).join('\n');
}

function stateSetup(opts: Parameters<typeof setup>[0] = {}) {
  return setup({ mindState: stubMind({ nodes: world() }), mind: true, ...opts });
}

function dm(s: ReturnType<typeof setup>, text: string, extra: Partial<ContextRequest> = {}) {
  return s.request({
    audience: forMorgan,
    lane: DM_Z,
    sessionId: s.sessions.current(DM_Z).id,
    front: 'discord_dm',
    mode: 'private',
    foreground: true,
    turn: { kind: 'message', speaker: MORGAN, text, at: s.clock.now() },
    ...extra,
  });
}

function build(s: ReturnType<typeof setup>, req: ContextRequest) {
  const r = s.builder.build(req);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

describe('State path of the builder', () => {
  it('puts one State block before History, outside the user turn; the old layers are gone', () => {
    const s = stateSetup();
    seedWorld(s);
    const ctx = build(s, dm(s, 'did you finish the list?'));
    const parts = systemText(ctx.messages).map((p) => p.text);
    const state = parts.find((t) => t.startsWith('## State'));
    expect(state).toContain('done');
    expect(state).toContain('yuki_ct2');
    const all = parts.join('\n');
    expect(all).not.toContain('## Today');
    expect(all).not.toContain('Open promises');
    expect(all).not.toContain('What is going on');
    expect(all).not.toContain('You and Morgan');
    expect(all).not.toContain('About you lately');
    expect(all).toContain('Your impression of them');
    // The user message is the turn, with only how long to answer before it.
    const turn = lastUser(ctx.messages);
    expect(turn).toMatch(
      /^Their message is short: answer in two or three short sentences at most\.\n\n\[\d{2}:\d{2}, now\] Morgan: did you finish the list\?$/,
    );
    expect(turn).not.toContain('inner_state');
    // The moment's notes sit with the State, before History.
    expect(parts.some((t) => t.startsWith('## This moment'))).toBe(true);
    expect(ctx.state?.items.map((i) => i.id)).toEqual(['c1']);
    expect(ctx.layers.find((l) => l.layer === 'today')?.items).toEqual([
      { id: 'c1', kind: 'state:with_you' },
    ]);
    expect(ctx.tokens.today).toBe(0);
    expect(ctx.tokens.state).toBe(ctx.state?.tokens);
    expect(ctx.taint).toEqual(forMorgan);
  });

  it('keeps the budgets: total under the cap, near the target, History at least 5k verbatim, recall closed', () => {
    const s = stateSetup();
    seedWorld(s);
    for (let i = 0; i < 400; i++)
      s.say(
        DM_Z,
        i % 2 === 0 ? 'user' : 'yuki',
        `line ${String(i)}: we talked about the rigging of the hair, the skirt bones and the weight paint again and again`,
        forMorgan,
      );
    const ctx = build(s, dm(s, 'ok so what now with the model?'));
    expect(ctx.limitTokens).toBe(STATE_CHAT_BUDGETS.cap);
    expect(ctx.tokens.total).toBeLessThanOrEqual(STATE_CHAT_BUDGETS.cap);
    expect(ctx.tokens.total).toBeLessThanOrEqual(STATE_CHAT_BUDGETS.target + 500);
    expect(ctx.tokens.history).toBeGreaterThanOrEqual(STATE_CHAT_BUDGETS.historyMin);
    expect(ctx.tokens.state).toBeLessThanOrEqual(STATE_CHAT_BUDGETS.state);
    expect(ctx.tokens.person).toBeLessThanOrEqual(STATE_CHAT_BUDGETS.impression);
    expect(ctx.tokens.recall).toBe(0);
    expect(ctx.included.recallIds).toEqual([]);
  });

  it('opens recall (at most 1k) when the comprehension step or the turn asks for memory', () => {
    const s = stateSetup();
    seedWorld(s);
    const asked = build(
      s,
      dm(s, 'what about JWST exomoons and Hollywood Undead', {
        comprehension: {
          literal: 'asks about JWST exomoons',
          refers_to: [],
          asks_about_commitment: false,
          time_refs_resolved: [],
          needs_recall: true,
        },
      }),
    );
    expect(asked.tokens.recall).toBeGreaterThan(0);
    expect(asked.tokens.recall).toBeLessThanOrEqual(STATE_CHAT_BUDGETS.recallWhenAsked);
    const byWords = build(s, dm(s, 'do you remember JWST exomoons?'));
    expect(byWords.tokens.recall).toBeGreaterThan(0);
  });

  it('shows the comprehension note with the turn, as data', () => {
    const s = stateSetup();
    seedWorld(s);
    const ctx = build(
      s,
      dm(s, 'no grandma, I am with my parents only', {
        comprehension: {
          literal: 'says there is no grandma, only parents',
          refers_to: ['c1'],
          asks_about_commitment: false,
          time_refs_resolved: [],
          needs_recall: false,
        },
      }),
    );
    const turn = lastUser(ctx.messages);
    expect(turn).toContain('<data source="comprehension">');
    expect(turn).toContain('Literally: says there is no grandma, only parents');
    expect(turn.trim().endsWith('Morgan: no grandma, I am with my parents only')).toBe(true);
    expect(ctx.comprehensionShown).toBe(true);
  });

  it('keeps the core prefix byte-stable across turns, times and States', () => {
    const s = stateSetup();
    seedWorld(s);
    const a = build(s, dm(s, 'hi'));
    s.clock.advance(5 * 3_600_000);
    s.say(DM_Z, 'user', 'something new', forMorgan);
    const b = build(s, dm(s, 'what is new?'));
    const coreA = systemText(a.messages)[0];
    const coreB = systemText(b.messages)[0];
    expect(coreA?.cacheBreakpoint).toBe(true);
    expect(coreA?.text).toBe(coreB?.text);
    expect(coreA?.text).not.toMatch(/\d{2}:\d{2}/);
    expect(coreA?.text).not.toContain('## State');
  });

  it("shows the previous session's last lines verbatim when it is under 36 hours old", () => {
    const s = stateSetup();
    s.clock.set('2026-12-10T20:00:00Z');
    s.say(DM_Z, 'user', 'baking banana bread tomorrow at 7', forMorgan);
    s.say(DM_Z, 'yuki', 'try not to burn it', forMorgan);
    s.clock.set('2026-12-11T13:00:00Z');
    s.say(DM_Z, 'user', 'here it is', forMorgan);
    const ctx = build(s, dm(s, 'so?'));
    const all = ctx.messages
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join('\n');
    expect(all).toContain('baking banana bread tomorrow at 7');
    expect(all).toContain('try not to burn it');
    // Two days later it is too old: not verbatim any more.
    s.clock.set('2026-12-13T13:00:00Z');
    s.say(DM_Z, 'user', 'hello again', forMorgan);
    const later = build(s, dm(s, 'hey'));
    const allLater = later.messages
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join('\n');
    expect(allLater).not.toContain('baking banana bread tomorrow at 7');
  });

  it('a public lane never shows private mind items, even from a leaky store', () => {
    const s = setup({ mindState: stubMind({ nodes: world(), mode: 'leaky' }) });
    seedWorld(s);
    const ctx = build(
      s,
      s.request({
        audience: PUBLIC,
        lane: PUBLIC_CH,
        sessionId: s.sessions.current(PUBLIC_CH).id,
        front: 'discord_channel',
        mode: 'private',
        foreground: true,
        turn: { kind: 'message', speaker: MORGAN, text: 'hey yuki', at: s.clock.now() },
        participants: [MORGAN, TAYLOR],
      }),
    );
    const all = JSON.stringify(ctx.messages);
    expect(all).not.toContain('CANARY-MIND');
    expect(all).not.toContain('yuki_ct2');
    expect(all).not.toContain('Bad at 3D work');
    expect(ctx.taint).toEqual(PUBLIC);
  });

  it("Taylor's DM never shows Morgan's private mind items", () => {
    const s = setup({ mindState: stubMind({ nodes: world(), mode: 'leaky' }) });
    seedWorld(s);
    const forTaylor: Audience = privateTo(TAYLOR.id);
    const lane = 'discord:dm:222222222222222222';
    const ctx = build(
      s,
      s.request({
        audience: forTaylor,
        lane,
        sessionId: s.sessions.current(lane).id,
        front: 'discord_dm',
        mode: 'private',
        foreground: true,
        turn: { kind: 'message', speaker: TAYLOR, text: 'hi there', at: s.clock.now() },
      }),
    );
    const all = JSON.stringify(ctx.messages);
    expect(all).not.toContain('CANARY-MIND');
    expect(all).not.toContain('yuki_ct2');
    expect(ctx.taint).toEqual(forTaylor);
  });

  it('switches back to the older layers with context.state_block off', () => {
    const s = setup({
      mindState: stubMind({ nodes: world() }),
      context: { state_block: false },
    });
    seedWorld(s);
    const ctx = build(s, dm(s, 'hi'));
    expect(ctx.state).toBeUndefined();
    expect(s.builder.state(dm(s, 'hi'))).toBeUndefined();
    const all = systemText(ctx.messages)
      .map((p) => p.text)
      .join('\n');
    expect(all).not.toContain('## State');
    expect(lastUser(ctx.messages)).toContain('inner_state');
  });

  it('reuses a State assembled first (for the comprehension step)', () => {
    const s = stateSetup();
    seedWorld(s);
    const req = dm(s, 'list?');
    const pre = s.builder.state(req);
    expect(pre?.state.items.map((i) => i.id)).toEqual(['c1']);
    const ctx = build(s, { ...req, ...(pre ? { state: pre } : {}) });
    expect(ctx.state).toBe(pre?.state);
  });
});

describe('image captions in History', () => {
  it('shows an image with its one-line caption, or [image] without one', () => {
    const attachments = {
      forEvent: (eventId: string) =>
        eventId === 'ev-1'
          ? [
              {
                id: 'a1',
                eventId,
                kind: 'image' as const,
                mime: 'image/png',
                bytes: 10,
                sha256: 'a'.repeat(64),
                storagePath: 'x',
                visibility: forMorgan,
                caption: 'a loaf of banana bread\non a <b>plate</b>',
                captionModel: 'fake/vision',
                createdAt: '2026-12-11T00:00:00Z',
                expiresAt: null,
              },
            ]
          : [],
      captionFor: () => undefined,
    };
    const s = setup({ attachments });
    s.clock.set('2026-12-11T12:00:00Z');
    s.say(DM_Z, 'user', 'here is the bread [image]', forMorgan); // ev-1
    s.say(DM_Z, 'user', 'and another [image]', forMorgan); // ev-2: no caption
    const ctx = build(s, dm(s, 'well?'));
    const all = ctx.messages
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .join('\n');
    expect(all).toContain(
      'here is the bread [image: a loaf of banana bread on a &lt;b&gt;plate&lt;/b&gt;]',
    );
    expect(all).toContain('and another [image]');
  });
});
