import { err, ok, type Clock, type Result } from '@yuki/kernel';
import {
  hashTalkSecret,
  newTalkSecret,
  type PersonRepository,
  type TalkAccessRepository,
} from '@yuki/memory';
import type { StageProfileContract, TalkApi } from '@yuki/observability';
import type { TalkFront } from './talk.js';

/** Refused Discord logins allowed in {@link REFUSED_WINDOW_MS} before logging in pauses. */
const MAX_REFUSED_LOGINS = 20;
const REFUSED_WINDOW_MS = 10 * 60_000;

/** Who a Discord OAuth access token belongs to (id and display name), asked of Discord itself. */
export type DiscordWhoAmI = (
  accessToken: string,
) => Promise<
  Result<{ id: string; name: string }, { code: 'unauthorized' | 'unavailable'; message: string }>
>;

/** Dependencies of {@link createTalkApi}. */
export type TalkApiDeps = {
  /** Discord ids that may log in to the talk page (`talk.discord_login`). */
  discordLogin: readonly string[];
  /** Asks Discord who an access token belongs to. */
  discordWhoAmI: DiscordWhoAmI;
  talk: TalkFront;
  access: TalkAccessRepository;
  persons: Pick<PersonRepository, 'ensure'>;
  clock: Clock;
  historyLimit: number;
  stageProfile: () => StageProfileContract;
};

/**
 * The talk page as the API serves it: only a Discord account the config names logs in, as the
 * person that account is; a session decides who talks. The talk app never names a person
 * itself; it only carries the Discord access token once and then the session token it was given.
 */
export function createTalkApi(deps: TalkApiDeps): TalkApi {
  /** Times of refused Discord logins; past the limit every login waits. */
  let refused: number[] = [];
  const allowed = new Set(deps.discordLogin.map((id) => `discord:${id}`));
  const notAllowed = err({
    code: 'not_allowed' as const,
    message: 'this Discord account cannot talk here',
  });

  return {
    async loginDiscord(accessToken) {
      const now = deps.clock.nowMs();
      refused = refused.filter((t) => now - t < REFUSED_WINDOW_MS);
      if (refused.length >= MAX_REFUSED_LOGINS)
        return err({ code: 'rate_limited', message: 'too many refused logins; try again later' });
      const who = await deps.discordWhoAmI(accessToken);
      if (!who.ok) {
        if (who.error.code === 'unavailable')
          return err({ code: 'unavailable', message: 'Discord did not answer; try again' });
        refused.push(now);
        return notAllowed;
      }
      // Only a Discord id the config names. The person is the one that Discord account is,
      // known from Discord or new, the same way as when someone first writes to her there;
      // the name comes from Discord and is that user's own text.
      const personId = `discord:${who.value.id}`;
      if (!allowed.has(personId)) {
        refused.push(deps.clock.nowMs());
        return notAllowed;
      }
      const person = deps.persons.ensure(personId, who.value.name);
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
      // A session lasts only while the config still lets that Discord account in.
      if (s === undefined || !allowed.has(s.personId)) return undefined;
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
