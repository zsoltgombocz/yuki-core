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
    ok: z.literal(true),
    action: z.literal('undo'),
    id: z.string(),
    status: z.enum(['pending', 'uninvited']),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('voice'),
    id: z.string(),
    voice: z.boolean(),
  }),
  z.strictObject({ ok: z.literal(true), action: z.literal('invite'), id: z.string() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum([
      'invalid',
      'not_found',
      'failed',
      'not_approved',
      'listed',
      'exists',
      'blocked',
      'invited',
    ]),
    message: z.string(),
  }),
]);
/** What `talk revoke` did. */
export type TalkOutcome = z.infer<typeof talkOutcomeSchema>;

/** Options of {@link talkCommand}. */
export type TalkCommandOptions = { json?: boolean; name?: string; voice?: boolean };

/**
 * `yukictl talk sessions | revoke | requests | decide`: the talk page's sessions and requests.
 * The Discord ids in `talk.discord_login` always log in; anyone else files a request to talk.
 * `sessions` lists every login (and whether it is still let in), `revoke` ends one, `requests`
 * lists the requests (waiting ones first) and invitations, `decide <discord:id>
 * approve|reject|block|undo` answers one (undo: it waits again, or an unused invitation is
 * withdrawn), `voice <discord:id> on|off` gives an approved request her voice, and `invite
 * <discord id> [--name <name>] [--voice]` lets an account in before it asks.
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
      const invites = applicants.invites();
      if (opts.json === true) {
        out(JSON.stringify({ requests: list, invites }));
        return 0;
      }
      if (list.length === 0) out('no requests to talk');
      for (const i of invites)
        out(
          `${i.personId}  invited  ${i.name ?? ''}  since ${i.invitedAt.slice(0, 16)}${i.voice ? '  with voice' : ''}`,
        );
      for (const a of list)
        out(
          `${a.personId}  ${a.status.padEnd(8)} ${a.discordName}${a.email !== null ? ` <${a.email}>` : ''}  account since ${a.accountCreatedAt.slice(0, 10)}  asked ${a.appliedAt.slice(0, 16)}  logins ${String(a.logins)}${a.voice ? '  with voice' : ''}${a.invitedAt !== null ? '  invited' : ''}`,
        );
      return 0;
    }
    if (sub === 'decide') {
      const [id, decision] = rest;
      const decisions: readonly string[] = ['approve', 'reject', 'block', 'undo'];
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
            message: 'give discord:<id> and approve, reject, block or undo',
          });
        out('usage: yukictl talk decide <discord:id> approve|reject|block|undo');
        return 2;
      }
      if (decision === 'undo') {
        const u = applicants.undo(id);
        if (!u.ok) {
          if (opts.json === true)
            return print({
              ok: false,
              code: u.error.code === 'not_found' ? 'not_found' : 'invalid',
              message: u.error.message,
            });
          out(u.error.message);
          return 1;
        }
        const status = u.value.kind === 'pending' ? 'pending' : 'uninvited';
        // Waiting again, their open sessions no longer let them in (sessions check the status).
        if (opts.json === true) return print({ ok: true, action: 'undo', id, status });
        out(status === 'pending' ? `${id}: waiting again` : `${id}: invitation withdrawn`);
        return 0;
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
    if (sub === 'voice') {
      const [id, onOff] = rest;
      if (
        id === undefined ||
        (onOff !== 'on' && onOff !== 'off') ||
        rest.length !== 2 ||
        !/^discord:\d{15,21}$/.test(id)
      ) {
        if (opts.json === true)
          return print({ ok: false, code: 'invalid', message: 'give discord:<id> and on or off' });
        out('usage: yukictl talk voice <discord:id> on|off');
        return 2;
      }
      const r = applicants.setVoice(id, onOff === 'on');
      if (opts.json === true)
        return print(
          r.ok
            ? { ok: true, action: 'voice', id, voice: r.value.voice }
            : { ok: false, code: r.error.code, message: r.error.message },
        );
      out(r.ok ? `${id}: voice ${onOff}` : r.error.message);
      return r.ok ? 0 : 1;
    }
    if (sub === 'invite') {
      const discordId = rest[0];
      if (discordId === undefined || rest.length !== 1 || !/^\d{15,21}$/.test(discordId)) {
        if (opts.json === true)
          return print({ ok: false, code: 'invalid', message: 'give one numeric Discord id' });
        out('usage: yukictl talk invite <discord id> [--name <name>] [--voice]');
        return 2;
      }
      const id = `discord:${discordId}`;
      // The accounts on the list log in anyway: an invitation would only confuse the list.
      if (config.talk.discord_login.includes(discordId)) {
        const message = `${id} is on talk.discord_login already`;
        if (opts.json === true) return print({ ok: false, code: 'listed', message });
        out(message);
        return 1;
      }
      const r = applicants.invite({
        personId: id,
        name: opts.name ?? null,
        voice: opts.voice === true,
      });
      if (opts.json === true)
        return print(
          r.ok
            ? { ok: true, action: 'invite', id }
            : { ok: false, code: r.error.code, message: r.error.message },
        );
      out(r.ok ? `${id}: invited` : r.error.message);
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
      'usage: yukictl talk sessions | revoke <session id> | requests | decide <discord:id> approve|reject|block|undo | voice <discord:id> on|off | invite <discord id> [--name <name>] [--voice]',
    );
    return 2;
  } finally {
    db.close();
  }
}
