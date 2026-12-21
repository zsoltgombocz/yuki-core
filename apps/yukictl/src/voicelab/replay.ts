import { formatHhMm, type PersonId } from '@yuki/kernel';
import {
  privateTo,
  type MemoryRepository,
  type MessageRecord,
  type MessageRepository,
} from '@yuki/memory';
import { stringify } from 'yaml';
import type { Situation } from './spec.js';

/** History messages given to one replayed turn (the newest of that day). */
const HISTORY_MAX = 60;
/** Person facts and day lines given to one replayed turn. */
const FACTS_MAX = 30;
const TODAY_MAX = 30;

/** Local `YYYY-MM-DD` of an instant. */
function localDay(iso: string, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso));
}

/**
 * Situations from a real conversation (owner only): the owner's DM between
 * `from` and `to`. Each run of consecutive owner messages is one turn (as the
 * orchestrator would aggregate them); its history is that day's conversation
 * before it, with clock times; her own messages that answered nothing (an
 * outreach) are marked so. The day lines and person facts are the ones that
 * existed before the turn, so no later knowledge leaks in. What she actually
 * said is kept as `reference` (shown next to the candidates, never sent).
 */
export function replaySituations(input: {
  messages: Pick<MessageRepository, 'listChannel'>;
  memories: Pick<MemoryRepository, 'list'>;
  owner: { id: PersonId; name: string };
  lane: string;
  /** ISO instants (inclusive). */
  from: string;
  to: string;
  timezone: string;
}): Situation[] {
  const { owner, lane, timezone: tz } = input;
  const audience = privateTo(owner.id);
  const day = localDay(input.from, tz);
  const all = input.messages
    .listChannel(lane, audience, {})
    .filter((m) => localDay(m.ts, tz) === day && m.ts <= input.to);
  const userEvents = new Set(all.filter((m) => m.role === 'user').flatMap((m) => m.eventIds));
  const facts = input.memories.list(audience, {
    kinds: ['person_fact'],
    personId: owner.id,
    order: 'asc',
  });
  const today = input.memories.list(audience, { kinds: ['today'], order: 'asc' });

  const situations: Situation[] = [];
  let i = 0;
  while (i < all.length) {
    const m = all[i];
    if (m?.role !== 'user' || m.ts < input.from) {
      i++;
      continue;
    }
    // A run of owner messages is one turn.
    const turn: MessageRecord[] = [];
    while (all[i]?.role === 'user') {
      const x = all[i];
      if (x) turn.push(x);
      i++;
    }
    // What she actually answered: her messages carrying the turn's event ids (an
    // outreach after it is history of a later turn, not the answer).
    const turnEvents = new Set(turn.flatMap((x) => x.eventIds));
    const reply: MessageRecord[] = [];
    while (all[i]?.role === 'yuki' && all[i]?.eventIds.some((e) => turnEvents.has(e))) {
      const x = all[i];
      if (x) reply.push(x);
      i++;
    }
    const first = turn[0];
    const last = turn.at(-1);
    if (!first || !last) continue;
    const before = all.filter((x) => x.ts < first.ts).slice(-HISTORY_MAX);
    const hhmm = (iso: string) => formatHhMm(new Date(iso), tz);
    situations.push({
      id: `replay-${hhmm(last.ts).replace(':', '')}-${String(situations.length + 1)}`,
      front: 'dm',
      date: day,
      time: hhmm(last.ts),
      today: today
        .filter((t) => t.createdAt < first.ts && localDay(t.createdAt, tz) === day)
        .slice(-TODAY_MAX)
        .map((t) => `${hhmm(t.createdAt)} ${t.content}`),
      person_facts: facts
        .filter((f) => f.createdAt < first.ts && f.status === 'open')
        .slice(-FACTS_MAX)
        .map((f) => f.content),
      threads: [],
      history: before.map((x) =>
        x.role === 'user'
          ? { user: x.text, at: hhmm(x.ts) }
          : x.eventIds.some((e) => userEvents.has(e))
            ? { yuki: x.text, at: hhmm(x.ts) }
            : { yuki: x.text, at: hhmm(x.ts), outreach: true },
      ),
      turn: turn.map((x) => x.text).join('\n'),
      look_for:
        'a replayed real turn: compare the candidates with each other and with what she actually said',
      ...(reply.length > 0 ? { reference: reply.map((x) => x.text).join('\n') } : {}),
    });
  }
  return situations;
}

/** The situations as a YAML file for `yukictl voicelab --situations`. */
export function replayYaml(situations: readonly Situation[]): string {
  return `# Replayed real conversation: private, owner only. Do not commit.\n${stringify(situations)}`;
}
