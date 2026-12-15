import { PUBLIC, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { CONVERSATION_LOOKUP_LIMIT } from '../src/index.js';
import { TAYLOR, MORGAN, setup } from './helpers.js';

const GENERAL = 'discord:ch:1000000000000000010';
const OTHER = 'discord:ch:999';

function seed(s: ReturnType<typeof setup>) {
  const say = (
    channel: string,
    role: 'user' | 'yuki',
    text: string,
    person: string | null,
    vis = PUBLIC,
  ) =>
    s.messages.append({
      sessionId: s.sessions.current(channel).id,
      role,
      channel,
      text,
      ...(person !== null ? { personId: person } : {}),
      visibility: vis,
    });
  s.clock.advance(60_000);
  say(GENERAL, 'user', 'the album drops friday', MORGAN.id);
  say(GENERAL, 'yuki', 'finally!', null);
  say(GENERAL, 'user', 'single is called Hourglass', TAYLOR.id);
  say(OTHER, 'user', 'taylor alone somewhere else', TAYLOR.id);
  say('discord:dm:222222222222222222', 'user', 'taylor dm secret', TAYLOR.id, privateTo(TAYLOR.id));
  return say;
}

describe('conversation_lookup', () => {
  it('returns the conversations the speaker took part in, Yuki included, wrapped as data', async () => {
    const s = setup();
    seed(s);
    const r = await s.call('conversation_lookup', {}, s.dmCtx(MORGAN));
    expect(r.ok).toBe(true);
    expect(r.content).toContain('<data source="conversation"');
    expect(r.content).toContain('Morgan: the album drops friday');
    expect(r.content).toContain('Yuki: finally!');
    expect(r.content).toContain('Taylor: single is called Hourglass');
    expect(r.content).not.toContain('taylor alone'); // Morgan never took part there
    expect(r.content).not.toContain('taylor dm secret');
  });

  it('is audience-scoped and joins the taint', async () => {
    const s = setup();
    seed(s);
    // In a public lane, Taylor's own DM is not shown even though he took part in it.
    const pub = s.ctx(PUBLIC, { turnAuthor: TAYLOR, lane: GENERAL });
    const r = await s.call('conversation_lookup', {}, pub);
    expect(r.content).not.toContain('taylor dm secret');
    expect(r.content).toContain('taylor alone somewhere else');
    const dm = s.dmCtx(TAYLOR);
    const r2 = await s.call('conversation_lookup', { channel: '#999' }, dm);
    expect(r2.content).toContain('taylor alone');
    expect(r2.content).not.toContain('Hourglass');
    expect(dm.taint.current()).toEqual({ ok: true, value: privateTo(TAYLOR.id) });
  });

  it('leaves out the live window and honours since', async () => {
    const s = setup();
    const say = seed(s);
    const inGeneral = s.ctx(PUBLIC, { turnAuthor: MORGAN, lane: GENERAL });
    const r = await s.call('conversation_lookup', {}, inGeneral);
    expect(r.content).toBe('No messages found.'); // the current lane is already in History
    s.clock.advance(2 * 60 * 60_000);
    say(OTHER, 'user', 'later line from morgan', MORGAN.id);
    const late = await s.call('conversation_lookup', { since: '12:00' }, s.dmCtx(MORGAN));
    expect(late.content).toContain('later line from morgan');
    expect(late.content).not.toContain('album drops');
    const bad = await s.call('conversation_lookup', { since: 'yesterday-ish' }, s.dmCtx(MORGAN));
    expect(bad.code).toBe('invalid_since');
  });

  it(`returns at most ${String(CONVERSATION_LOOKUP_LIMIT)} messages, the newest`, async () => {
    const s = setup();
    const say = seed(s);
    for (let i = 0; i < 120; i++) say(OTHER, 'user', `line ${String(i)}`, MORGAN.id);
    const r = await s.call('conversation_lookup', { channel: '999' }, s.dmCtx(MORGAN));
    expect(r.content).toContain('older messages left out');
    expect(r.content).toContain('line 119');
    expect(r.content).not.toContain('line 39\n');
    expect((r.content.match(/Morgan: line /g) ?? []).length).toBe(CONVERSATION_LOOKUP_LIMIT);
  });

  it('is a chat tool only', async () => {
    const s = setup();
    expect(s.registry.definitions('chat').map((d) => d.name)).toContain('conversation_lookup');
    expect(s.registry.definitions('slow').map((d) => d.name)).not.toContain('conversation_lookup');
  });
});
