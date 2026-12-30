import { err, ok, type AppError, type Clock, type Result } from '@yuki/kernel';
import type { Db } from './db.js';

/** Where a request to talk stands: waiting for the owner, let in, turned down, or blocked. */
export const TALK_APPLICANT_STATUSES = ['pending', 'approved', 'rejected', 'blocked'] as const;
/** A request's status. */
export type TalkApplicantStatus = (typeof TALK_APPLICANT_STATUSES)[number];

/** The owner's decision on a request. */
export type TalkApplicantDecision = 'approve' | 'reject' | 'block';

/** Someone who asked to talk with her on the talk page. */
export type TalkApplicant = {
  personId: string;
  /** Their Discord name: their own text, shown to the owner only. */
  discordName: string;
  /** Their e-mail from Discord, when Discord gave one. */
  email: string | null;
  /** When the Discord account was made (read from its id). */
  accountCreatedAt: string;
  /** When they confirmed they are 18 or older. */
  adultConfirmedAt: string;
  status: TalkApplicantStatus;
  appliedAt: string;
  decidedAt: string | null;
  /** Login attempts so far (the first one included). */
  logins: number;
};

/** Discord's epoch (2015-01-01T00:00:00Z): an id's top bits count milliseconds since then. */
const DISCORD_EPOCH_MS = 1_420_070_400_000;

/** When a Discord account (or anything with a Discord id) was made, read from its id. */
export function discordCreatedAt(snowflake: string): string | undefined {
  if (!/^\d{15,21}$/.test(snowflake)) return undefined;
  const ms = Number(BigInt(snowflake) >> 22n) + DISCORD_EPOCH_MS;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The `talk_applicants` table. */
export interface TalkApplicantRepository {
  /** The request of one Discord account (`discord:<id>`), if any. */
  get(personId: string): TalkApplicant | undefined;
  /** Every request, those waiting first, then the newest. */
  list(): TalkApplicant[];
  /**
   * A login of an account not on the owner's list: a first one files a request (the account
   * must confirm being 18 or older); a later one counts the attempt and refreshes the name and
   * e-mail. The status is never changed here.
   */
  apply(input: {
    personId: string;
    discordName: string;
    email: string | null;
    adultConfirmed: boolean;
  }): Result<TalkApplicant, AppError<'adult_required' | 'invalid'>>;
  /** The owner's decision: approve, turn down or block. */
  decide(
    personId: string,
    decision: TalkApplicantDecision,
  ): Result<TalkApplicant, AppError<'not_found'>>;
  /**
   * Remove a request for good (the person deleted their data): a later login files a new
   * request, which needs the age confirmed again and the owner's decision again. Returns
   * whether there was one.
   */
  remove(personId: string): boolean;
}

type Row = {
  person_id: string;
  discord_name: string;
  email: string | null;
  account_created_at: string;
  adult_confirmed_at: string;
  status: TalkApplicantStatus;
  applied_at: string;
  decided_at: string | null;
  logins: number;
};

const toApplicant = (r: Row): TalkApplicant => ({
  personId: r.person_id,
  discordName: r.discord_name,
  email: r.email,
  accountCreatedAt: r.account_created_at,
  adultConfirmedAt: r.adult_confirmed_at,
  status: r.status,
  appliedAt: r.applied_at,
  decidedAt: r.decided_at,
  logins: r.logins,
});

const DECIDED: Readonly<Record<TalkApplicantDecision, TalkApplicantStatus>> = {
  approve: 'approved',
  reject: 'rejected',
  block: 'blocked',
};

/** A plain e-mail address, or null (Discord's text, kept short). */
function cleanEmail(email: string | null): string | null {
  if (email === null) return null;
  const e = email.trim().slice(0, 254);
  return /^[^\s@]+@[^\s@]+$/.test(e) ? e : null;
}

/** Create the SQLite {@link TalkApplicantRepository}. */
export function createTalkApplicantRepository(
  db: Db,
  deps: { clock: Clock },
): TalkApplicantRepository {
  const get = (personId: string): TalkApplicant | undefined => {
    const r = db
      .prepare<[string], Row>('SELECT * FROM talk_applicants WHERE person_id = ?')
      .get(personId);
    return r ? toApplicant(r) : undefined;
  };

  return {
    get,
    list() {
      return db
        .prepare<[], Row>(
          "SELECT * FROM talk_applicants ORDER BY status = 'pending' DESC, applied_at DESC",
        )
        .all()
        .map(toApplicant);
    },
    apply(input) {
      const id = /^discord:(\d{15,21})$/.exec(input.personId)?.[1];
      const created = id !== undefined ? discordCreatedAt(id) : undefined;
      if (created === undefined)
        return err({ code: 'invalid', message: 'not a Discord account id' });
      const name = input.discordName.trim().slice(0, 100) || 'someone';
      const email = cleanEmail(input.email);
      const known = get(input.personId);
      if (known) {
        db.prepare(
          'UPDATE talk_applicants SET discord_name = ?, email = COALESCE(?, email), logins = logins + 1 WHERE person_id = ?',
        ).run(name, email, input.personId);
        const after = get(input.personId);
        return after ? ok(after) : err({ code: 'invalid', message: input.personId });
      }
      if (!input.adultConfirmed)
        return err({ code: 'adult_required', message: 'confirm that you are 18 or older' });
      const at = deps.clock.now().toISOString();
      db.prepare(
        `INSERT INTO talk_applicants (person_id, discord_name, email, account_created_at,
           adult_confirmed_at, status, applied_at, decided_at, logins)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, 1)`,
      ).run(input.personId, name, email, created, at, at);
      const made = get(input.personId);
      return made ? ok(made) : err({ code: 'invalid', message: input.personId });
    },
    decide(personId, decision) {
      const at = deps.clock.now().toISOString();
      const r = db
        .prepare('UPDATE talk_applicants SET status = ?, decided_at = ? WHERE person_id = ?')
        .run(DECIDED[decision], at, personId);
      if (r.changes === 0)
        return err({ code: 'not_found', message: `no request to talk from ${personId}` });
      const after = get(personId);
      return after ? ok(after) : err({ code: 'not_found', message: personId });
    },
    remove(personId) {
      return (
        db.prepare('DELETE FROM talk_applicants WHERE person_id = ?').run(personId).changes > 0
      );
    },
  };
}
