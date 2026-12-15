import { formatHhMm, type ChannelId, type PersonId } from '@yuki/kernel';
import type { MessageRepository } from '@yuki/memory';

/** A content-free fact about a private conversation. */
export type AwarenessStub = {
  personName: string;
  /** When the person last wrote privately. */
  at: Date;
  replied: boolean;
};

/** Produces awareness stubs for people in a public conversation. */
export interface AwarenessSource {
  stubsFor(people: readonly { id: PersonId; name: string }[], since: Date): AwarenessStub[];
}

/**
 * Stubs from DM activity timestamps only: the repository call used here
 * returns no content, so a stub cannot carry any.
 */
export function createDmAwarenessSource(deps: {
  messages: Pick<MessageRepository, 'activitySummary'>;
  dmChannelFor: (person: PersonId) => ChannelId | undefined;
}): AwarenessSource {
  return {
    stubsFor(people, since) {
      const out: AwarenessStub[] = [];
      for (const p of people) {
        const channel = deps.dmChannelFor(p.id);
        if (channel === undefined) continue;
        const a = deps.messages.activitySummary(channel);
        if (a.lastUserAt === undefined) continue;
        const at = new Date(a.lastUserAt);
        if (at < since) continue;
        out.push({
          personName: p.name,
          at,
          replied: a.lastYukiAt !== undefined && a.lastYukiAt >= a.lastUserAt,
        });
      }
      return out;
    },
  };
}

/** The only allowed shape of a rendered stub (checked by tests). */
export const AWARENESS_STUB_PATTERN =
  /^<awareness>[^<>\n]{1,64} sent you a DM at \d{2}:\d{2}; you have (not replied yet|replied)\.<\/awareness>$/;

/** Render a stub. Names are sanitized; nothing else is variable. */
export function renderStub(stub: AwarenessStub, timezone: string): string {
  const name = stub.personName.replace(/[<>\n]/g, '').slice(0, 64) || 'someone';
  const status = stub.replied ? 'replied' : 'not replied yet';
  return `<awareness>${name} sent you a DM at ${formatHhMm(stub.at, timezone)}; you have ${status}.</awareness>`;
}
