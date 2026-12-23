import { PUBLIC, privateTo } from '@yuki/memory';
import type { Config } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { DM_J, DM_Z, MORGAN, PUBLIC_CH, TAYLOR, audiences, render, setup } from './fixtures.js';

const TALK_Z = `web:talk:${MORGAN.id}`;
const TALK_J = `web:talk:${TAYLOR.id}`;

type S = ReturnType<typeof setup>;

function talkRequest(s: S, lane: string, speaker: { id: string; name: string }, text: string) {
  return s.request({
    audience: privateTo(speaker.id),
    lane,
    sessionId: s.sessions.current(lane).id,
    front: lane.startsWith('web:') ? 'web_chat' : 'discord_dm',
    mode: 'private',
    foreground: true,
    turn: { kind: 'message', speaker, text, at: s.clock.now() },
  });
}

function build(s: S, req: Parameters<S['builder']['build']>[0]) {
  const r = s.builder.build(req);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

/** Only the conversation turns, without the system layers (Today may name other lanes). */
function historyText(messages: Parameters<typeof render>[0]): string {
  return render(messages.slice(1));
}

function historyItems(ctx: ReturnType<typeof build>) {
  return ctx.layers.find((l) => l.layer === 'history')?.items ?? [];
}

function setupAt(context?: Partial<Config['context']>) {
  const s = setup(context ? { context } : {});
  s.clock.set('2026-12-11T18:00:00Z');
  return s;
}

describe("a person's private lanes as one conversation", () => {
  it('a conversation started in the DM goes on on the talk page, marked by where it was said', () => {
    const s = setupAt();
    s.say(DM_Z, 'user', 'watched that film tonight', audiences.morgan);
    s.say(DM_Z, 'yuki', 'and? how was it', audiences.morgan);
    s.clock.advance(10 * 60_000);
    s.say(TALK_Z, 'user', 'so, the ending', audiences.morgan);
    const ctx = build(s, talkRequest(s, TALK_Z, MORGAN, 'it was strange'));
    const text = historyText(ctx.messages);
    expect(text).toMatch(/\[Discord DM · \d\d:\d\d, [^\]]+\] Morgan: watched that film tonight/);
    expect(text).toContain('and? how was it');
    expect(text).toMatch(/\[web · \d\d:\d\d, [^\]]+\] Morgan: so, the ending/);
    expect(text.indexOf('watched that film')).toBeLessThan(text.indexOf('and? how was it'));
    expect(text.indexOf('and? how was it')).toBeLessThan(text.indexOf('so, the ending'));
    const items = historyItems(ctx);
    expect(items).toContainEqual({ id: DM_Z, kind: 'merged_lane:2' });
    expect(items.filter((i) => i.kind === 'merged_message')).toHaveLength(2);
  });

  it('and the other way: the DM sees what was said on the talk page', () => {
    const s = setupAt();
    s.say(TALK_Z, 'user', 'writing from the page now', audiences.morgan);
    s.say(TALK_Z, 'yuki', 'oh, the page', audiences.morgan);
    s.clock.advance(5 * 60_000);
    const ctx = build(s, talkRequest(s, DM_Z, MORGAN, 'back on discord'));
    const text = historyText(ctx.messages);
    expect(text).toMatch(/\[web · [^\]]+\] Morgan: writing from the page now/);
    expect(text).toContain('oh, the page');
  });

  it('brings nothing older than the window from the other lane', () => {
    const s = setupAt();
    s.say(DM_Z, 'user', 'old dm line', audiences.morgan);
    s.clock.advance(7 * 3_600_000);
    const ctx = build(s, talkRequest(s, TALK_Z, MORGAN, 'hi'));
    expect(render(ctx.messages)).not.toContain('old dm line');
    expect(historyItems(ctx).some((i) => i.kind.startsWith('merged_lane'))).toBe(false);
  });

  it('switched off, History holds the current lane only and its lines carry no lane mark', () => {
    const s = setupAt({ merge_private_lanes: { enabled: false, window_hours: 6 } });
    s.say(DM_Z, 'user', 'dm only words', audiences.morgan);
    s.clock.advance(60_000);
    s.say(TALK_Z, 'user', 'page words', audiences.morgan);
    const ctx = build(s, talkRequest(s, TALK_Z, MORGAN, 'hi'));
    const text = historyText(ctx.messages);
    expect(text).not.toContain('dm only words');
    expect(text).not.toContain('[web ·');
    expect(text).toMatch(/\[\d\d:\d\d, [^\]]+\] Morgan: page words/);
  });

  it('never merges another person, a public channel, or a line meant for more than one person', () => {
    const s = setupAt();
    s.say(DM_J, 'user', 'taylor secret bluepear7', audiences.taylor, TAYLOR.id);
    s.say(TALK_J, 'user', 'taylor page words greenfig3', audiences.taylor, TAYLOR.id);
    s.say(PUBLIC_CH, 'user', 'morgan in public redplum5', PUBLIC, MORGAN.id);
    s.say(DM_Z, 'user', 'shared line whitekiwi9', privateTo(MORGAN.id, TAYLOR.id), MORGAN.id);
    s.say(DM_Z, 'user', 'morgan dm secret orangelime1', audiences.morgan);
    const forMorgan = historyText(build(s, talkRequest(s, TALK_Z, MORGAN, 'hi')).messages);
    expect(forMorgan).toContain('orangelime1');
    for (const canary of ['bluepear7', 'greenfig3', 'redplum5', 'whitekiwi9'])
      expect(forMorgan).not.toContain(canary);
    const forTaylor = build(s, talkRequest(s, TALK_J, TAYLOR, 'hey'));
    const all = render(forTaylor.messages);
    for (const canary of ['orangelime1', 'whitekiwi9', 'redplum5'])
      expect(historyText(forTaylor.messages)).not.toContain(canary);
    expect(all).not.toContain('orangelime1');
    expect(historyText(forTaylor.messages)).toContain('bluepear7');
  });

  it('a public channel turn merges nothing', () => {
    const s = setupAt();
    s.say(DM_Z, 'user', 'private dm words', audiences.morgan);
    const ctx = build(
      s,
      s.request({
        audience: PUBLIC,
        lane: PUBLIC_CH,
        sessionId: s.sessions.current(PUBLIC_CH).id,
        front: 'discord_channel',
        mode: 'private',
        foreground: true,
        turn: { kind: 'message', speaker: MORGAN, text: 'hello all', at: s.clock.now() },
      }),
    );
    expect(render(ctx.messages)).not.toContain('private dm words');
  });

  it('the merged History is cut like any History: the oldest go first', () => {
    const s = setupAt({ history_max_turns: 4 });
    for (let i = 1; i <= 6; i++) s.say(DM_Z, 'user', `dm line ${String(i)}`, audiences.morgan);
    s.say(TALK_Z, 'user', 'page line', audiences.morgan);
    const ctx = build(s, talkRequest(s, TALK_Z, MORGAN, 'hi'));
    const text = historyText(ctx.messages);
    expect(text).toContain('page line');
    expect(text).toContain('dm line 6');
    expect(text).not.toContain('dm line 1');
    expect(ctx.included.messageIds.length).toBeLessThanOrEqual(4);
  });
});
