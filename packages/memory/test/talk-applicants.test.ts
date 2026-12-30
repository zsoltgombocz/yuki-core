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
