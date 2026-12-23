import { createHash, randomBytes } from 'node:crypto';
import { err, ok, type AppError, type Clock, type IdGenerator, type Result } from '@yuki/kernel';
import type { Db } from './db.js';

/**
 * The hash stored for an invite code or a session token: lowercase hex SHA-256 of its UTF-8.
 * Whoever makes a code (the CLI, the web platform) hashes it the same way.
 */
export function hashTalkSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** A new random invite code or session token (32 bytes, base64url). */
export function newTalkSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Longest name a visitor may give. */
export const TALK_NAME_MAX = 40;

/**
 * A name a visitor typed, cleaned: spaces collapsed and trimmed; letters, digits, spaces and
 * `. ' _ -` only, 1–40 characters. Undefined when nothing acceptable is left. The name is the
 * visitor's own text and is treated like any display name a platform gives.
 */
export function cleanTalkName(raw: string): string | undefined {
  const name = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (name.length === 0 || name.length > TALK_NAME_MAX) return undefined;
  if (!/^[\p{L}\p{M}\p{N} .'_-]+$/u.test(name)) return undefined;
  if (!/[\p{L}\p{N}]/u.test(name)) return undefined;
  return name;
}

/** What an invite is now. */
export type TalkInviteState = 'open' | 'used' | 'expired' | 'revoked';

/** An invite link of the talk page (its code is never stored). */
export type TalkInvite = {
  id: string;
  /** The person every use talks as; null: each use makes a new person under the name given. */
  personId: string | null;
  /** The person's name, or the owner's note of who the link is for. */
  label: string;
  maxUses: number;
  uses: number;
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  state: TalkInviteState;
};

/** A device that redeemed an invite or logged in with Discord. */
export type TalkSession = {
  id: string;
  /** The invite it redeemed; null for a Discord login. */
  inviteId: string | null;
  /** How it was opened. */
  via: 'invite' | 'discord';
  personId: string;
  personName: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
};

/** Why an invite was not made. */
export type TalkInviteError = AppError<'invalid' | 'code_taken'>;
/**
 * Why an invite did not open a session. Unknown, used up, expired and revoked codes are one
 * answer, so a guess learns nothing; `name_required` / `invalid_name` only for a live invite
 * that opens a new person.
 */
export type TalkRedeemError = AppError<'invalid_invite' | 'name_required' | 'invalid_name'>;

/** The `talk_invites` and `talk_sessions` tables. */
export interface TalkAccessRepository {
  /** Store an invite by the hash of its code; it expires after `days`. */
  createInvite(input: {
    codeHash: string;
    /** Every use talks as this person (no name is asked). */
    personId?: string;
    label: string;
    maxUses: number;
    createdBy: string;
    days: number;
  }): Result<TalkInvite, TalkInviteError>;
  /** Every invite, newest first. */
  invites(): TalkInvite[];
  /** Every session, newest first. */
  sessions(): TalkSession[];
  /**
   * Use an invite: a session with `tokenHash`. An invite for a person talks as them; one
   * without gets a new person from `createPerson(name)` under the visitor's `name`. One
   * transaction; the use is counted.
   */
  redeem(input: {
    codeHash: string;
    tokenHash: string;
    name?: string;
    personName: (personId: string) => string | undefined;
    createPerson: (name: string) => string;
  }): Result<TalkSession, TalkRedeemError>;
  /** A session for an existing person without an invite (a Discord login the config allows). */
  openSession(input: { tokenHash: string; personId: string; personName: string }): TalkSession;
  /** The live session with this token hash (neither it nor its invite revoked); marks it seen. */
  session(tokenHash: string): TalkSession | undefined;
  /** Revoke an invite (and every session it opened) or one session. */
  revoke(id: string): Result<{ kind: 'invite' | 'session'; id: string }, AppError<'not_found'>>;
}

type InviteRow = {
  id: string;
  code_hash: string;
  person_id: string | null;
  label: string;
  max_uses: number;
  uses: number;
  created_at: string;
  created_by: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

type SessionRow = {
  id: string;
  token_hash: string;
  invite_id: string | null;
  via: 'invite' | 'discord';
  person_id: string;
  person_name: string;
  created_at: string;
  last_seen_at: string;
  revoked_at: string | null;
};

const HEX64 = /^[0-9a-f]{64}$/;
/** A session's last-seen time is written at most this often. */
const SEEN_EVERY_MS = 60_000;

/** Create the SQLite {@link TalkAccessRepository}. */
export function createTalkAccessRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): TalkAccessRepository {
  const stateOf = (r: InviteRow, nowMs: number): TalkInviteState =>
    r.revoked_at !== null
      ? 'revoked'
      : r.uses >= r.max_uses
        ? 'used'
        : Date.parse(r.expires_at) <= nowMs
          ? 'expired'
          : 'open';
  const toInvite = (r: InviteRow, nowMs: number): TalkInvite => ({
    id: r.id,
    personId: r.person_id,
    label: r.label,
    maxUses: r.max_uses,
    uses: r.uses,
    createdAt: r.created_at,
    createdBy: r.created_by,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
    state: stateOf(r, nowMs),
  });
  const toSession = (r: SessionRow): TalkSession => ({
    id: r.id,
    inviteId: r.invite_id,
    via: r.via,
    personId: r.person_id,
    personName: r.person_name,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    revokedAt: r.revoked_at,
  });

  const insertSession = (row: SessionRow): void => {
    db.prepare(
      `INSERT INTO talk_sessions (id, token_hash, invite_id, via, person_id, person_name,
         created_at, last_seen_at, revoked_at)
       VALUES (@id, @token_hash, @invite_id, @via, @person_id, @person_name, @created_at,
         @last_seen_at, @revoked_at)`,
    ).run(row);
  };

  return {
    createInvite(input) {
      const label = input.label.replace(/\s+/g, ' ').trim();
      if (!HEX64.test(input.codeHash))
        return err({ code: 'invalid', message: 'the code hash is not 64 hex characters' });
      if (label === '' || label.length > 80)
        return err({ code: 'invalid', message: 'the label must have 1–80 characters' });
      if (!Number.isInteger(input.days) || input.days < 1 || input.days > 90)
        return err({ code: 'invalid', message: 'days must be 1–90' });
      if (!Number.isInteger(input.maxUses) || input.maxUses < 1 || input.maxUses > 100)
        return err({ code: 'invalid', message: 'uses must be 1–100' });
      const known = db
        .prepare<[string], { id: string }>('SELECT id FROM talk_invites WHERE code_hash = ?')
        .get(input.codeHash);
      if (known) return err({ code: 'code_taken', message: 'this code is already an invite' });
      const now = deps.clock.now();
      const row: InviteRow = {
        id: deps.ids(),
        code_hash: input.codeHash,
        person_id: input.personId ?? null,
        label,
        max_uses: input.maxUses,
        uses: 0,
        created_at: now.toISOString(),
        created_by: input.createdBy,
        expires_at: new Date(now.getTime() + input.days * 86_400_000).toISOString(),
        last_used_at: null,
        revoked_at: null,
      };
      db.prepare(
        `INSERT INTO talk_invites (id, code_hash, person_id, label, max_uses, uses, created_at,
           created_by, expires_at, last_used_at, revoked_at)
         VALUES (@id, @code_hash, @person_id, @label, @max_uses, @uses, @created_at,
           @created_by, @expires_at, @last_used_at, @revoked_at)`,
      ).run(row);
      return ok(toInvite(row, now.getTime()));
    },
    invites() {
      const nowMs = deps.clock.nowMs();
      return db
        .prepare<[], InviteRow>('SELECT * FROM talk_invites ORDER BY created_at DESC, id DESC')
        .all()
        .map((r) => toInvite(r, nowMs));
    },
    sessions() {
      return db
        .prepare<[], SessionRow>('SELECT * FROM talk_sessions ORDER BY created_at DESC, id DESC')
        .all()
        .map(toSession);
    },
    redeem(input) {
      const invalid = err({
        code: 'invalid_invite' as const,
        message: 'this invite link is not valid (unknown, used up, expired or revoked)',
      });
      if (!HEX64.test(input.codeHash) || !HEX64.test(input.tokenHash)) return invalid;
      return db.transaction((): Result<TalkSession, TalkRedeemError> => {
        const r = db
          .prepare<[string], InviteRow>('SELECT * FROM talk_invites WHERE code_hash = ?')
          .get(input.codeHash);
        const now = deps.clock.now();
        if (!r || stateOf(r, now.getTime()) !== 'open') return invalid;
        let personId: string;
        let personName: string;
        if (r.person_id !== null) {
          personId = r.person_id;
          personName = input.personName(r.person_id) ?? r.label;
        } else {
          if (input.name === undefined)
            return err({ code: 'name_required', message: 'this invite asks for your name' });
          const name = cleanTalkName(input.name);
          if (name === undefined)
            return err({
              code: 'invalid_name',
              message: `a name of 1–${String(TALK_NAME_MAX)} letters, digits and spaces`,
            });
          personId = input.createPerson(name);
          personName = name;
        }
        const at = now.toISOString();
        const row: SessionRow = {
          id: deps.ids(),
          token_hash: input.tokenHash,
          invite_id: r.id,
          via: 'invite',
          person_id: personId,
          person_name: personName,
          created_at: at,
          last_seen_at: at,
          revoked_at: null,
        };
        insertSession(row);
        db.prepare('UPDATE talk_invites SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(
          at,
          r.id,
        );
        return ok(toSession(row));
      })();
    },
    openSession(input) {
      if (!HEX64.test(input.tokenHash)) throw new Error('the token hash is not 64 hex characters');
      const at = deps.clock.now().toISOString();
      const row: SessionRow = {
        id: deps.ids(),
        token_hash: input.tokenHash,
        invite_id: null,
        via: 'discord',
        person_id: input.personId,
        person_name: input.personName,
        created_at: at,
        last_seen_at: at,
        revoked_at: null,
      };
      insertSession(row);
      return toSession(row);
    },
    session(tokenHash) {
      if (!HEX64.test(tokenHash)) return undefined;
      const r = db
        .prepare<[string], SessionRow>(
          `SELECT s.* FROM talk_sessions s LEFT JOIN talk_invites i ON i.id = s.invite_id
           WHERE s.token_hash = ? AND s.revoked_at IS NULL AND i.revoked_at IS NULL`,
        )
        .get(tokenHash);
      if (!r) return undefined;
      const now = deps.clock.now();
      if (now.getTime() - Date.parse(r.last_seen_at) >= SEEN_EVERY_MS) {
        r.last_seen_at = now.toISOString();
        db.prepare('UPDATE talk_sessions SET last_seen_at = ? WHERE id = ?').run(
          r.last_seen_at,
          r.id,
        );
      }
      return toSession(r);
    },
    revoke(id) {
      const at = deps.clock.now().toISOString();
      const invite = db
        .prepare<[string], { id: string }>('SELECT id FROM talk_invites WHERE id = ?')
        .get(id);
      if (invite) {
        db.transaction(() => {
          db.prepare(
            'UPDATE talk_invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?',
          ).run(at, id);
          db.prepare(
            'UPDATE talk_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE invite_id = ?',
          ).run(at, id);
        })();
        return ok({ kind: 'invite', id });
      }
      const s = db
        .prepare('UPDATE talk_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
        .run(at, id);
      if (s.changes > 0) return ok({ kind: 'session', id });
      return err({ code: 'not_found', message: `no invite or session ${id}` });
    },
  };
}
