import { join } from 'node:path';
import { createIdGenerator, createSystemClock, type Config } from '@yuki/kernel';
import {
  createPersonRepository,
  createTalkAccessRepository,
  hashTalkSecret,
  newTalkSecret,
  openDatabase,
} from '@yuki/memory';
import { z } from 'zod';

/** What `talk invite | revoke --json` did (the web's admin request reads it). */
export const talkOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('invite'),
    id: z.string(),
    label: z.string(),
    uses: z.number().int(),
    expiresAt: z.string(),
  }),
  z.strictObject({
    ok: z.literal(true),
    action: z.literal('revoke'),
    id: z.string(),
    kind: z.enum(['invite', 'session']),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['invalid', 'unknown_person', 'not_found', 'failed']),
    message: z.string(),
  }),
]);
/** What `talk invite | revoke` did. */
export type TalkOutcome = z.infer<typeof talkOutcomeSchema>;

/** Options of {@link talkCommand}. */
export type TalkCommandOptions = {
  json?: boolean;
  name?: string;
  person?: string;
  uses?: string;
  days?: string;
  /** The hash of a code its maker keeps (the web platform); absent: a code is made here. */
  codeHash?: string;
  /** Who asked: `cli` (default) or `web`. */
  by?: string;
};

/**
 * `yukictl talk invite | invites | revoke`: the talk page's invite links. An invite is for an
 * existing person (`--person`, no name asked) or opens a new person under the name each
 * visitor gives (`--name` is then the owner's note of who it is for); `--uses` lets several
 * people use one link, each a person of their own. The code is printed once and only its
 * hash is kept.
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
    const ids = createIdGenerator({ clock });
    const access = createTalkAccessRepository(db, { clock, ids });
    const persons = createPersonRepository(db, { clock });
    if (sub === 'invite') {
      const fail = (code: 'invalid' | 'unknown_person', message: string): number => {
        if (opts.json === true) return print({ ok: false, code, message });
        out(message);
        return 1;
      };
      const uses = opts.uses === undefined ? 1 : Number(opts.uses);
      const days = opts.days === undefined ? config.talk.invite_days : Number(opts.days);
      let label = opts.name;
      if (opts.person !== undefined) {
        const p = persons.get(opts.person);
        if (!p) return fail('unknown_person', `no person ${opts.person}`);
        label ??= p.displayName;
      }
      if (label === undefined)
        return fail('invalid', 'give --name <who it is for> or --person <person id>');
      if (opts.codeHash !== undefined && !/^[0-9a-f]{64}$/.test(opts.codeHash))
        return fail('invalid', '--code-hash must be 64 lowercase hex characters');
      const code = opts.codeHash === undefined ? newTalkSecret() : undefined;
      const r = access.createInvite({
        codeHash: opts.codeHash ?? hashTalkSecret(code ?? ''),
        ...(opts.person !== undefined ? { personId: opts.person } : {}),
        label,
        maxUses: uses,
        createdBy: opts.by === 'web' ? 'web' : 'cli',
        days,
      });
      if (!r.ok) return fail('invalid', r.error.message);
      const inv = r.value;
      if (opts.json === true)
        return print({
          ok: true,
          action: 'invite',
          id: inv.id,
          label: inv.label,
          uses: inv.maxUses,
          expiresAt: inv.expiresAt,
        });
      out(
        `invite ${inv.id} for ${inv.label}: ${String(inv.maxUses)} use(s), until ${inv.expiresAt}`,
      );
      if (code !== undefined) {
        const base = config.talk.public_url?.replace(/\/+$/, '');
        out(
          base !== undefined
            ? `${base}/i/${code}`
            : `code: ${code} (set talk.public_url for a link)`,
        );
        out('Shown only now: only its hash is kept.');
      }
      return 0;
    }
    if (sub === 'invites') {
      const invites = access.invites();
      const sessions = access.sessions();
      if (opts.json === true) {
        out(JSON.stringify({ invites, sessions }));
        return 0;
      }
      if (invites.length === 0) out('no invites');
      for (const s of sessions.filter((x) => x.via === 'discord'))
        out(
          `discord session ${s.id}  ${s.personName} (${s.personId})  seen ${s.lastSeenAt.slice(0, 16)}${s.revokedAt !== null ? '  revoked' : ''}`,
        );
      for (const i of invites) {
        out(
          `${i.id}  ${i.state.padEnd(7)}  ${i.label}  ${String(i.uses)}/${String(i.maxUses)} used  until ${i.expiresAt.slice(0, 16)}${i.personId !== null ? `  as ${i.personId}` : ''}`,
        );
        for (const s of sessions.filter((x) => x.inviteId === i.id))
          out(
            `    session ${s.id}  ${s.personName} (${s.personId})  seen ${s.lastSeenAt.slice(0, 16)}${s.revokedAt !== null ? '  revoked' : ''}`,
          );
      }
      return 0;
    }
    if (sub === 'revoke') {
      const id = rest[0];
      if (id === undefined || rest.length !== 1) {
        if (opts.json === true)
          return print({ ok: false, code: 'invalid', message: 'give one invite or session id' });
        out('usage: yukictl talk revoke <invite id | session id>');
        return 2;
      }
      const r = access.revoke(id);
      if (opts.json === true)
        return print(
          r.ok
            ? { ok: true, action: 'revoke', id, kind: r.value.kind }
            : { ok: false, code: 'not_found', message: r.error.message },
        );
      out(r.ok ? `${r.value.kind} ${id} revoked` : r.error.message);
      return r.ok ? 0 : 1;
    }
    out(
      'usage: yukictl talk invite (--name <who> | --person <id>) [--uses N] [--days N] | invites | revoke <id>',
    );
    return 2;
  } finally {
    db.close();
  }
}
