import { join } from 'node:path';
import { createIdGenerator, createSystemClock, type Config } from '@yuki/kernel';
import {
  createTalkAccessRepository,
  createTalkApplicantRepository,
  openDatabase,
  type TalkApplicantDecision,
} from '@yuki/memory';
import { z } from 'zod';

/** What `talk revoke --json` did (the web's admin request reads it). */
export const talkOutcomeSchema = z.union([
  z.strictObject({ ok: z.literal(true), action: z.literal('revoke'), id: z.string() }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('decide'),
    id: z.string(),
    status: z.enum(['approved', 'rejected', 'blocked']),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['invalid', 'not_found', 'failed']),
    message: z.string(),
  }),
]);
/** What `talk revoke` did. */
export type TalkOutcome = z.infer<typeof talkOutcomeSchema>;

/** Options of {@link talkCommand}. */
export type TalkCommandOptions = { json?: boolean };

/**
 * `yukictl talk sessions | revoke | requests | decide`: the talk page's sessions and requests.
 * The Discord ids in `talk.discord_login` always log in; anyone else files a request to talk.
 * `sessions` lists every login (and whether it is still let in), `revoke` ends one, `requests`
 * lists the requests (waiting ones first), and `decide <discord:id> approve|reject|block`
 * answers one.
 */
export function talkCommand(
  config: Config,
  args: string[],
  out: (l: string) => void,
  opts: TalkCommandOptions = {},
): number {
  const [sub, ...rest] = args;
  const clock = createSystemClock();
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  const print = (o: TalkOutcome): number => {
    out(JSON.stringify(o));
    return o.ok ? 0 : 1;
  };
  try {
    const access = createTalkAccessRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const applicants = createTalkApplicantRepository(db, { clock });
    if (sub === 'requests') {
      const list = applicants.list();
      if (opts.json === true) {
        out(JSON.stringify({ requests: list }));
        return 0;
      }
      if (list.length === 0) out('no requests to talk');
      for (const a of list)
        out(
          `${a.personId}  ${a.status.padEnd(8)} ${a.discordName}${a.email !== null ? ` <${a.email}>` : ''}  account since ${a.accountCreatedAt.slice(0, 10)}  asked ${a.appliedAt.slice(0, 16)}  logins ${String(a.logins)}`,
        );
      return 0;
    }
    if (sub === 'decide') {
      const [id, decision] = rest;
      const decisions: readonly string[] = ['approve', 'reject', 'block'];
      if (
        id === undefined ||
        decision === undefined ||
        rest.length !== 2 ||
        !decisions.includes(decision) ||
        !/^discord:\d{15,21}$/.test(id)
      ) {
        if (opts.json === true)
          return print({
            ok: false,
            code: 'invalid',
            message: 'give discord:<id> and approve, reject or block',
          });
        out('usage: yukictl talk decide <discord:id> approve|reject|block');
        return 2;
      }
      const r = applicants.decide(id, decision as TalkApplicantDecision);
      if (opts.json === true) {
        if (!r.ok) return print({ ok: false, code: 'not_found', message: r.error.message });
        const status = r.value.status;
        // A decision always leaves it approved, rejected or blocked.
        if (status === 'pending')
          return print({ ok: false, code: 'failed', message: 'the request is still waiting' });
        return print({ ok: true, action: 'decide', id, status });
      }
      out(r.ok ? `${id}: ${r.value.status}` : r.error.message);
      return r.ok ? 0 : 1;
    }
    if (sub === 'sessions') {
      const allowed = new Set(config.talk.discord_login.map((id) => `discord:${id}`));
      const sessions = access.sessions().map((s) => ({ ...s, allowed: allowed.has(s.personId) }));
      if (opts.json === true) {
        out(JSON.stringify({ discordLogin: config.talk.discord_login, sessions }));
        return 0;
      }
      out(
        config.talk.discord_login.length === 0
          ? 'nobody may log in (talk.discord_login is empty)'
          : `may log in: ${config.talk.discord_login.join(', ')}`,
      );
      if (sessions.length === 0) out('no sessions');
      for (const s of sessions)
        out(
          `${s.id}  ${s.personName} (${s.personId})  since ${s.createdAt.slice(0, 16)}  seen ${s.lastSeenAt.slice(0, 16)}${s.revokedAt !== null ? '  ended' : s.allowed ? '' : '  no longer allowed'}`,
        );
      return 0;
    }
    if (sub === 'revoke') {
      const id = rest[0];
      if (id === undefined || rest.length !== 1) {
        if (opts.json === true)
          return print({ ok: false, code: 'invalid', message: 'give one session id' });
        out('usage: yukictl talk revoke <session id>');
        return 2;
      }
      const r = access.revoke(id);
      if (opts.json === true)
        return print(
          r.ok
            ? { ok: true, action: 'revoke', id }
            : { ok: false, code: 'not_found', message: r.error.message },
        );
      out(r.ok ? `session ${id} ended` : r.error.message);
      return r.ok ? 0 : 1;
    }
    out(
      'usage: yukictl talk sessions | revoke <session id> | requests | decide <discord:id> approve|reject|block',
    );
    return 2;
  } finally {
    db.close();
  }
}
