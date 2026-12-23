import { err, ok, type Clock, type IdGenerator } from '@yuki/kernel';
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

/** Dependencies of {@link createTalkApi}. */
export type TalkApiDeps = {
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
    session(token) {
      const s = deps.access.session(hashTalkSecret(token));
      return s && { sessionId: s.id, personId: s.personId, personName: s.personName };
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
