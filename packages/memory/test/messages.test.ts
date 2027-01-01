import { describe, expect, it } from 'vitest';
import { PUBLIC, privateTo } from '../src/index.js';
import { TAYLOR, MORGAN, setupDb } from './helpers.js';

describe('sessions and messages', () => {
  it('opens one session per channel and local day', () => {
    const { sessions, clock } = setupDb();
    const a = sessions.current('discord:dm:1');
    expect(sessions.current('discord:dm:1').id).toBe(a.id);
    clock.set('2026-12-11T23:30:00Z'); // 00:30 next local day
    const b = sessions.current('discord:dm:1');
    expect(b.id).not.toBe(a.id);
    expect(b.day).toBe('2026-12-12');
    expect(sessions.previous('discord:dm:1', '2026-12-12')?.id).toBe(a.id);
  });

  it('filters messages by audience and returns the newest N oldest-first', () => {
    const { sessions, messages, clock } = setupDb();
    const s = sessions.current('discord:ch:9');
    const add = (text: string, visibility = PUBLIC) => {
      clock.advance(1000);
      messages.append({
        sessionId: s.id,
        role: 'user',
        channel: 'discord:ch:9',
        text,
        visibility,
        personId: MORGAN,
      });
    };
    add('one');
    add('two');
    add('secret', privateTo(TAYLOR));
    add('three');
    expect(messages.listSession(s.id, PUBLIC).map((m) => m.text)).toEqual(['one', 'two', 'three']);
    expect(messages.listChannel('discord:ch:9', PUBLIC, { limit: 2 }).map((m) => m.text)).toEqual([
      'two',
      'three',
    ]);
    expect(messages.listChannel('discord:ch:9', privateTo(TAYLOR)).map((m) => m.text)).toContain(
      'secret',
    );
    expect(messages.lastActivity('discord:ch:9')).toBe(clock.now().toISOString());
  });

  it('keeps which pictures went with her message, and only those', () => {
    const { sessions, messages } = setupDb();
    const s = sessions.current('discord:dm:1');
    const withPicture = messages.append({
      sessionId: s.id,
      role: 'yuki',
      channel: 'discord:dm:1',
      text: 'here it is',
      visibility: privateTo(MORGAN),
      attachments: ['media/2027-01-01-aaaaaaaaaaaa.png'],
    }).id;
    const wordsOnly = messages.append({
      sessionId: s.id,
      role: 'yuki',
      channel: 'discord:dm:1',
      text: 'and a sketch',
      visibility: privateTo(MORGAN),
    }).id;
    expect(messages.picturesSent(withPicture)).toBe(1);
    expect(messages.picturesSent(wordsOnly)).toBe(0);
    expect(messages.picturesSent('no-such-id')).toBe(0);
    const [a, b] = messages.listSession(s.id, privateTo(MORGAN));
    expect(a?.attachments).toEqual(['media/2027-01-01-aaaaaaaaaaaa.png']);
    expect(b?.attachments).toBeUndefined();
  });

  it('finds messages by platform id only within the audience', () => {
    const { sessions, messages } = setupDb();
    const s = sessions.current('discord:dm:1');
    const { id } = messages.append({
      sessionId: s.id,
      role: 'yuki',
      channel: 'discord:dm:1',
      text: 'hi',
      visibility: privateTo(MORGAN),
    });
    messages.setPlatformMessageId(id, '777');
    expect(messages.findByPlatformId('777', privateTo(MORGAN))?.id).toBe(id);
    expect(messages.findByPlatformId('777', PUBLIC)).toBeUndefined();
  });

  it('finds the message stored for an event without exposing content', () => {
    const { sessions, messages } = setupDb();
    const s = sessions.current('discord:dm:1');
    const { id } = messages.append({
      sessionId: s.id,
      role: 'user',
      channel: 'discord:dm:1',
      text: 'hi',
      visibility: privateTo(MORGAN),
      eventIds: ['01HZZZZZZZZZZZZZZZZZZZZZZA', '01HZZZZZZZZZZZZZZZZZZZZZZB'],
    });
    expect(messages.idForEvent('01HZZZZZZZZZZZZZZZZZZZZZZB')).toBe(id);
    expect(messages.idForEvent('01HZZZZZZZZZZZZZZZZZZZZZZC')).toBeUndefined();
  });
});
