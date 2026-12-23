import { createHash, randomBytes } from 'node:crypto';
import { err, ok, type AppError, type Clock, type IdGenerator, type Result } from '@yuki/kernel';
import type { Db } from './db.js';

/** The hash stored for a session token: lowercase hex SHA-256 of its UTF-8. */
export function hashTalkSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** A new random session token (32 bytes, base64url). */
export function newTalkSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** A device logged in to the talk page with a Discord account the config lets in. */
export type TalkSession = {
  id: string;
  personId: string;
  personName: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
};

/** The `talk_sessions` table. */
export interface TalkAccessRepository {
  /** Every session, newest first. */
  sessions(): TalkSession[];
  /** A new session of a person, stored by the hash of its token. */
  openSession(input: { tokenHash: string; personId: string; personName: string }): TalkSession;
  /** The live (not ended) session with this token hash; marks it seen. */
  session(tokenHash: string): TalkSession | undefined;
  /** End a session. */
  revoke(id: string): Result<{ id: string }, AppError<'not_found'>>;
}

type SessionRow = {
  id: string;
  token_hash: string;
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
  const toSession = (r: SessionRow): TalkSession => ({
    id: r.id,
    personId: r.person_id,
    personName: r.person_name,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    revokedAt: r.revoked_at,
  });

  return {
    sessions() {
      return db
        .prepare<[], SessionRow>('SELECT * FROM talk_sessions ORDER BY created_at DESC, id DESC')
        .all()
        .map(toSession);
    },
    openSession(input) {
      if (!HEX64.test(input.tokenHash)) throw new Error('the token hash is not 64 hex characters');
      const at = deps.clock.now().toISOString();
      const row: SessionRow = {
        id: deps.ids(),
        token_hash: input.tokenHash,
        person_id: input.personId,
        person_name: input.personName,
        created_at: at,
        last_seen_at: at,
        revoked_at: null,
      };
      db.prepare(
        `INSERT INTO talk_sessions (id, token_hash, person_id, person_name, created_at,
           last_seen_at, revoked_at)
         VALUES (@id, @token_hash, @person_id, @person_name, @created_at, @last_seen_at,
           @revoked_at)`,
      ).run(row);
      return toSession(row);
    },
    session(tokenHash) {
      if (!HEX64.test(tokenHash)) return undefined;
      const r = db
        .prepare<[string], SessionRow>(
          'SELECT * FROM talk_sessions WHERE token_hash = ? AND revoked_at IS NULL',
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
      const s = db
        .prepare('UPDATE talk_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?')
        .run(at, id);
      if (s.changes > 0) return ok({ id });
      return err({ code: 'not_found', message: `no talk session ${id}` });
    },
  };
}
