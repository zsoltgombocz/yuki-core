import { err, ok, type Clock, type IdGenerator, type Result } from '@yuki/kernel';
import {
  hashTalkSecret,
  newTalkSecret,
  type PersonRepository,
  type TalkAccessRepository,
} from '@yuki/memory';
import type { StageProfileContract, TalkApi } from '@yuki/observability';
import type { TalkFront } from './talk.js';

/** Failed invite codes allowed in {@link FAILED_WINDOW_MS} before redeeming pauses. */
const MAX_FAILED = 20;
const FAILED_WINDOW_MS = 10 * 60_000;

/** Refused Discord logins allowed in {@link FAILED_WINDOW_MS} before logging in pauses. */
const MAX_REFUSED_LOGINS = 20;

/** Who a Discord OAuth access token belongs to, asked of Discord itself. */
export type DiscordWhoAmI = (
  accessToken: string,
) => Promise<Result<{ id: string }, { code: 'unauthorized' | 'unavailable'; message: string }>>;

/** Dependencies of {@link createTalkApi}. */
export type TalkApiDeps = {
  /** Discord ids that log in with Discord without an invite (`talk.discord_login`). */
  discordLogin: readonly string[];
  /** Asks Discord who an access token belongs to. */
  discordWhoAmI: DiscordWhoAmI;
  talk: TalkFront;
  access: TalkAccessRepository;
  persons: Pick<PersonRepository, 'ensure' | 'get'>;
  ids: IdGenerator;
  clock: Clock;
  historyLimit: number;
  stageProfile: () => StageProfileContract;
};

/**
 * The talk page as the API serves it: invites open sessions, a session decides who talks.
 * The talk app never names a person itself; it only carries the session token it was given.
 */
export function createTalkApi(deps: TalkApiDeps): TalkApi {
  /** Times of failed invite codes (guessing); past the limit every code waits. */
  let failed: number[] = [];
  /** Times of refused Discord logins; past the limit every login waits. */
  let refused: number[] = [];
  const allowed = new Set(deps.discordLogin.map((id) => `discord:${id}`));
  const notAllowed = err({
    code: 'not_allowed' as const,
    message: 'this Discord account cannot log in here; ask for an invite link',
  });

  return {
    redeem(code, name) {
      const now = deps.clock.nowMs();
      failed = failed.filter((t) => now - t < FAILED_WINDOW_MS);
      if (failed.length >= MAX_FAILED)
        return err({
          code: 'rate_limited',
          message: 'too many invalid invite codes; try again later',
        });
      const token = newTalkSecret();
      const r = deps.access.redeem({
        codeHash: hashTalkSecret(code),
        tokenHash: hashTalkSecret(token),
        ...(name !== undefined ? { name } : {}),
        personName: (id) => deps.persons.get(id)?.displayName,
        // Each name given on an invite is a new person of their own.
        createPerson: (n) => deps.persons.ensure(`web:${deps.ids()}`, n).id,
      });
      if (!r.ok) {
        if (r.error.code === 'invalid_invite') failed.push(now);
        return err({ code: r.error.code, message: r.error.message });
      }
      return ok({ session: token, sessionId: r.value.id, personName: r.value.personName });
    },
    async loginDiscord(accessToken) {
      const now = deps.clock.nowMs();
      refused = refused.filter((t) => now - t < FAILED_WINDOW_MS);
      if (refused.length >= MAX_REFUSED_LOGINS)
        return err({ code: 'rate_limited', message: 'too many refused logins; try again later' });
      const who = await deps.discordWhoAmI(accessToken);
      if (!who.ok) {
        if (who.error.code === 'unavailable')
          return err({ code: 'unavailable', message: 'Discord did not answer; try again' });
        refused.push(now);
        return notAllowed;
      }
      // Only a Discord id the config names, and only as the person she already knows.
      const personId = `discord:${who.value.id}`;
      const person = allowed.has(personId) ? deps.persons.get(personId) : undefined;
      if (person === undefined) {
        refused.push(deps.clock.nowMs());
        return notAllowed;
      }
      const token = newTalkSecret();
      const s = deps.access.openSession({
        tokenHash: hashTalkSecret(token),
        personId,
        personName: person.displayName,
      });
      return ok({ session: token, sessionId: s.id, personName: s.personName });
    },
    session(token) {
      const s = deps.access.session(hashTalkSecret(token));
      // A Discord login lasts only while the config still lets that person in.
      if (s === undefined || (s.via === 'discord' && !allowed.has(s.personId))) return undefined;
      return { sessionId: s.id, personId: s.personId, personName: s.personName };
    },
    send(session, text) {
      return deps.talk.send(
        { personId: session.personId, name: session.personName, sessionId: session.sessionId },
        text,
      );
    },
    history: (personId) => deps.talk.history(personId, deps.historyLimit),
    subscribe: (personId, listener) => deps.talk.subscribe(personId, listener),
    stageProfile: deps.stageProfile,
  };
}
