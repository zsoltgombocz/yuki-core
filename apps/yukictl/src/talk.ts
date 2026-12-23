import { join } from 'node:path';
import { createIdGenerator, createSystemClock, type Config } from '@yuki/kernel';
import { createTalkAccessRepository, openDatabase } from '@yuki/memory';
import { z } from 'zod';

/** What `talk revoke --json` did (the web's admin request reads it). */
export const talkOutcomeSchema = z.union([
  z.strictObject({ ok: z.literal(true), action: z.literal('revoke'), id: z.string() }),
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
 * `yukictl talk sessions | revoke`: the talk page's sessions. Only the Discord ids in
 * `talk.discord_login` log in there; `sessions` lists every login (and whether the config still
 * lets it in), `revoke` ends one.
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
    out('usage: yukictl talk sessions | revoke <session id>');
    return 2;
  } finally {
    db.close();
  }
}
