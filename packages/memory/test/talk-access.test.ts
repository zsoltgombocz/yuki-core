import { describe, expect, it } from 'vitest';
import { cleanTalkName, createTalkAccessRepository, hashTalkSecret } from '../src/index.js';
import { MORGAN, setupDb } from './helpers.js';

function setup() {
  const d = setupDb();
  const access = createTalkAccessRepository(d.db, { clock: d.clock, ids: d.ids });
  let n = 0;
  const redeem = (code: string, name?: string) =>
    access.redeem({
      codeHash: hashTalkSecret(code),
      tokenHash: hashTalkSecret(`token-${String(n++)}`),
      ...(name !== undefined ? { name } : {}),
      personName: (id) => d.persons.get(id)?.displayName,
      createPerson: (nm) => d.persons.ensure(`web:${d.ids()}`, nm).id,
    });
  const make = (code: string, over: { personId?: string; maxUses?: number; days?: number } = {}) =>
    access.createInvite({
      codeHash: hashTalkSecret(code),
      label: 'a friend',
      maxUses: 1,
      createdBy: 'cli',
      days: 7,
      ...over,
    });
  return { ...d, access, redeem, make };
}

describe('talk access', () => {
  it('stores only hashes: neither the code nor the session token is in the database', () => {
    const { db, make, redeem } = setup();
    expect(make('the-secret-invite-code').ok).toBe(true);
    const r = redeem('the-secret-invite-code', 'Taylor');
    expect(r.ok).toBe(true);
    const dump = JSON.stringify([
      db.prepare('SELECT * FROM talk_invites').all(),
      db.prepare('SELECT * FROM talk_sessions').all(),
    ]);
    expect(dump).not.toContain('the-secret-invite-code');
    expect(dump).not.toContain('token-0');
    expect(dump).toContain(hashTalkSecret('the-secret-invite-code'));
  });

  it('an invite without a person asks for a name and makes a new person per use', () => {
    const { make, redeem, access, persons } = setup();
    make('group-code', { maxUses: 2 });
    expect(redeem('group-code')).toMatchObject({ ok: false, error: { code: 'name_required' } });
    expect(redeem('group-code', '{{system}}')).toMatchObject({
      ok: false,
      error: { code: 'invalid_name' },
    });
    const a = redeem('group-code', 'Taylor');
    const b = redeem('group-code', 'Casey');
    if (!a.ok || !b.ok) throw new Error('not redeemed');
    expect(a.value.personId).not.toBe(b.value.personId);
    expect(persons.get(b.value.personId)?.displayName).toBe('Casey');
    expect(redeem('group-code', 'Riley')).toMatchObject({
      ok: false,
      error: { code: 'invalid_invite' },
    });
    expect(access.invites()[0]).toMatchObject({ uses: 2, maxUses: 2, state: 'used' });
  });

  it('an invite for a person talks as them and asks no name', () => {
    const { make, redeem, persons } = setup();
    persons.ensure(MORGAN, 'Morgan');
    make('morgan-code', { personId: MORGAN });
    const r = redeem('morgan-code');
    expect(r).toMatchObject({ ok: true, value: { personId: MORGAN, personName: 'Morgan' } });
  });

  it('expired, revoked and unknown codes get one and the same answer', async () => {
    const { make, redeem, access, clock } = setup();
    make('old-code', { days: 1 });
    const revoked = make('revoked-code');
    if (!revoked.ok) throw new Error('not made');
    access.revoke(revoked.value.id);
    await clock.advanceAsync(2 * 86_400_000);
    for (const c of ['old-code', 'revoked-code', 'never-made-code'])
      expect(redeem(c, 'Taylor'), c).toMatchObject({
        ok: false,
        error: { code: 'invalid_invite' },
      });
    expect(
      access
        .invites()
        .map((i) => i.state)
        .sort(),
    ).toEqual(['expired', 'revoked']);
  });

  it('a session lives until it or its invite is revoked', () => {
    const { make, redeem, access } = setup();
    make('one', { maxUses: 2 });
    const a = redeem('one', 'Taylor');
    const b = redeem('one', 'Casey');
    if (!a.ok || !b.ok) throw new Error('not redeemed');
    expect(access.session(hashTalkSecret('token-0'))?.id).toBe(a.value.id);
    expect(access.revoke(a.value.id)).toMatchObject({ ok: true, value: { kind: 'session' } });
    expect(access.session(hashTalkSecret('token-0'))).toBeUndefined();
    expect(access.session(hashTalkSecret('token-1'))?.id).toBe(b.value.id);
    expect(access.revoke(a.value.inviteId ?? '')).toMatchObject({
      ok: true,
      value: { kind: 'invite' },
    });
    expect(access.session(hashTalkSecret('token-1'))).toBeUndefined();
    expect(access.revoke('NOPE').ok).toBe(false);
  });

  it('a Discord login session has no invite and lives until it is revoked', () => {
    const { access } = setup();
    const s = access.openSession({
      tokenHash: hashTalkSecret('discord-token'),
      personId: 'discord:111',
      personName: 'Morgan',
    });
    expect(s).toMatchObject({ inviteId: null, via: 'discord', personId: 'discord:111' });
    expect(access.session(hashTalkSecret('discord-token'))?.id).toBe(s.id);
    expect(access.revoke(s.id)).toMatchObject({ ok: true, value: { kind: 'session' } });
    expect(access.session(hashTalkSecret('discord-token'))).toBeUndefined();
  });

  it('refuses a malformed invite', () => {
    const { access, make } = setup();
    expect(make('c', { maxUses: 0 }).ok).toBe(false);
    expect(make('c', { days: 91 }).ok).toBe(false);
    expect(
      access.createInvite({
        codeHash: 'not-hex',
        label: 'x',
        maxUses: 1,
        createdBy: 'cli',
        days: 1,
      }).ok,
    ).toBe(false);
    expect(make('same').ok).toBe(true);
    expect(make('same')).toMatchObject({ ok: false, error: { code: 'code_taken' } });
  });

  it('cleans a visitor name: spaces collapsed, markup and control characters refused', () => {
    expect(cleanTalkName("  Zoë   Ó'Brien ")).toBe("Zoë Ó'Brien");
    expect(cleanTalkName('Taylor\u0000')).toBeUndefined();
    expect(cleanTalkName('<script>')).toBeUndefined();
    expect(cleanTalkName('---')).toBeUndefined();
    expect(cleanTalkName('x'.repeat(41))).toBeUndefined();
    expect(cleanTalkName('')).toBeUndefined();
  });
});
