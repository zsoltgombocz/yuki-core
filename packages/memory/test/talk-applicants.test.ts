import { createFakeClock, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  createTalkApplicantRepository,
  discordCreatedAt,
  migrate,
  openDatabase,
} from '../src/index.js';

function setup() {
  const clock = createFakeClock('2026-12-30T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  return { clock, repo: createTalkApplicantRepository(db, { clock }) };
}

const MORGAN = 'discord:175928847299117063';

describe('requests to talk', () => {
  it('reads when a Discord account was made from its id', () => {
    expect(discordCreatedAt('175928847299117063')).toBe('2016-04-30T11:18:25.796Z');
    expect(discordCreatedAt('nope')).toBeUndefined();
  });

  it('files a request only with the age confirmed; a later login counts and keeps the status', () => {
    const s = setup();
    const noAge = s.repo.apply({
      personId: MORGAN,
      discordName: 'Morgan',
      email: 'morgan@example.com',
      adultConfirmed: false,
    });
    expect(noAge.ok ? 'ok' : noAge.error.code).toBe('adult_required');
    const filed = unwrap(
      s.repo.apply({
        personId: MORGAN,
        discordName: '  Morgan  ',
        email: 'morgan@example.com',
        adultConfirmed: true,
      }),
    );
    expect(filed).toMatchObject({
      status: 'pending',
      discordName: 'Morgan',
      email: 'morgan@example.com',
      accountCreatedAt: '2016-04-30T11:18:25.796Z',
      adultConfirmedAt: '2026-12-30T10:00:00.000Z',
      logins: 1,
    });
    s.clock.advance(60_000);
    const again = unwrap(
      s.repo.apply({
        personId: MORGAN,
        discordName: 'Morgan M',
        email: null,
        adultConfirmed: false,
      }),
    );
    expect(again).toMatchObject({
      status: 'pending',
      discordName: 'Morgan M',
      email: 'morgan@example.com',
      logins: 2,
    });
    const bad = s.repo.apply({
      personId: 'web:someone',
      discordName: 'x',
      email: null,
      adultConfirmed: true,
    });
    expect(bad.ok ? 'ok' : bad.error.code).toBe('invalid');
  });

  it('the owner approves, turns down or blocks; waiting ones are listed first', () => {
    const s = setup();
    unwrap(
      s.repo.apply({ personId: MORGAN, discordName: 'Morgan', email: null, adultConfirmed: true }),
    );
    s.clock.advance(1000);
    const taylor = 'discord:275928847299117063';
    unwrap(
      s.repo.apply({
        personId: taylor,
        discordName: 'Taylor',
        email: 'not an email',
        adultConfirmed: true,
      }),
    );
    expect(s.repo.get(taylor)?.email).toBeNull();
    expect(unwrap(s.repo.decide(MORGAN, 'approve'))).toMatchObject({
      status: 'approved',
      decidedAt: '2026-12-30T10:00:01.000Z',
    });
    expect(s.repo.list().map((a) => a.personId)).toEqual([taylor, MORGAN]);
    expect(unwrap(s.repo.decide(taylor, 'block')).status).toBe('blocked');
    const missing = s.repo.decide('discord:375928847299117063', 'reject');
    expect(missing.ok ? 'ok' : missing.error.code).toBe('not_found');
  });
});

describe('the owner’s finer choices on requests', () => {
  const TAYLOR = 'discord:175928847299117064';
  const file = (s: ReturnType<typeof setup>, personId: string) =>
    unwrap(s.repo.apply({ personId, discordName: 'Taylor', email: null, adultConfirmed: true }));

  it('gives her voice only to an approved request, and undo takes it back to waiting without it', () => {
    const s = setup();
    file(s, TAYLOR);
    const early = s.repo.setVoice(TAYLOR, true);
    expect(early.ok ? 'ok' : early.error.code).toBe('not_approved');
    unwrap(s.repo.decide(TAYLOR, 'approve'));
    unwrap(s.repo.setVoice(TAYLOR, true));
    expect(s.repo.get(TAYLOR)).toMatchObject({ status: 'approved', voice: true });
    const undone = unwrap(s.repo.undo(TAYLOR));
    expect(undone.kind).toBe('pending');
    expect(s.repo.get(TAYLOR)).toMatchObject({ status: 'pending', voice: false, decidedAt: null });
    const again = s.repo.undo(TAYLOR);
    expect(again.ok ? 'ok' : again.error.code).toBe('invalid');
    const nobody = s.repo.undo(MORGAN);
    expect(nobody.ok ? 'ok' : nobody.error.code).toBe('not_found');
  });

  it('invites an account before it asks; the first login makes it an approved request that remembers the invitation', () => {
    const s = setup();
    const inv = unwrap(s.repo.invite({ personId: MORGAN, name: '  Mo ', voice: true }));
    expect(inv).toEqual({
      personId: MORGAN,
      name: 'Mo',
      voice: true,
      invitedAt: '2026-12-30T10:00:00.000Z',
    });
    const twice = s.repo.invite({ personId: MORGAN, name: null, voice: false });
    expect(twice.ok ? 'ok' : twice.error.code).toBe('invited');
    expect(s.repo.invites().map((i) => i.personId)).toEqual([MORGAN]);
    s.clock.advance(60_000);
    const accepted = unwrap(
      s.repo.acceptInvite({ personId: MORGAN, discordName: 'Morgan', email: 'm@example.com' }),
    );
    expect(accepted).toMatchObject({
      status: 'approved',
      voice: true,
      invitedAt: '2026-12-30T10:00:00.000Z',
      adultConfirmedAt: '2026-12-30T10:01:00.000Z',
      discordName: 'Morgan',
    });
    expect(s.repo.invites()).toEqual([]);
  });

  it('refuses to invite one who already asked or is blocked, and undo withdraws an unused invitation', () => {
    const s = setup();
    file(s, TAYLOR);
    const asked = s.repo.invite({ personId: TAYLOR, name: null, voice: false });
    expect(asked.ok ? 'ok' : asked.error.code).toBe('exists');
    unwrap(s.repo.decide(TAYLOR, 'block'));
    const blocked = s.repo.invite({ personId: TAYLOR, name: null, voice: false });
    expect(blocked.ok ? 'ok' : blocked.error.code).toBe('blocked');
    const bad = s.repo.invite({ personId: 'discord:nope', name: null, voice: false });
    expect(bad.ok ? 'ok' : bad.error.code).toBe('invalid');
    unwrap(s.repo.invite({ personId: MORGAN, name: null, voice: false }));
    unwrap(s.repo.setVoice(MORGAN, true));
    expect(s.repo.invitation(MORGAN)?.voice).toBe(true);
    expect(unwrap(s.repo.undo(MORGAN)).kind).toBe('uninvited');
    expect(s.repo.invitation(MORGAN)).toBeUndefined();
  });
});
