import { describe, expect, it } from 'vitest';
import { createTalkAccessRepository, hashTalkSecret } from '../src/index.js';
import { MORGAN, setupDb } from './helpers.js';

function setup() {
  const d = setupDb();
  const access = createTalkAccessRepository(d.db, { clock: d.clock, ids: d.ids });
  const open = (token: string) =>
    access.openSession({
      tokenHash: hashTalkSecret(token),
      personId: MORGAN,
      personName: 'Morgan',
    });
  return { ...d, access, open };
}

describe('talk access', () => {
  it('stores only the hash of a session token', () => {
    const { db, open } = setup();
    open('the-secret-session-token');
    const dump = JSON.stringify(db.prepare('SELECT * FROM talk_sessions').all());
    expect(dump).not.toContain('the-secret-session-token');
    expect(dump).toContain(hashTalkSecret('the-secret-session-token'));
  });

  it('a session lives until it is ended', () => {
    const { access, open } = setup();
    const s = open('tok-a');
    expect(access.session(hashTalkSecret('tok-a'))).toMatchObject({
      id: s.id,
      personId: MORGAN,
      personName: 'Morgan',
    });
    expect(access.session(hashTalkSecret('tok-b'))).toBeUndefined();
    expect(access.session('not-a-hash')).toBeUndefined();
    expect(access.revoke(s.id)).toEqual({ ok: true, value: { id: s.id } });
    expect(access.session(hashTalkSecret('tok-a'))).toBeUndefined();
    expect(access.sessions()[0]?.revokedAt).not.toBeNull();
    expect(access.revoke('nope')).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('marks a session seen at most once a minute', () => {
    const { access, open, clock } = setup();
    const s = open('tok-c');
    clock.advance(30_000);
    access.session(hashTalkSecret('tok-c'));
    expect(access.sessions()[0]?.lastSeenAt).toBe(s.lastSeenAt);
    clock.advance(40_000);
    access.session(hashTalkSecret('tok-c'));
    expect(access.sessions()[0]?.lastSeenAt).not.toBe(s.lastSeenAt);
  });

  it('refuses a malformed token hash', () => {
    const { access } = setup();
    expect(() =>
      access.openSession({ tokenHash: 'x', personId: MORGAN, personName: 'M' }),
    ).toThrow();
  });
});
