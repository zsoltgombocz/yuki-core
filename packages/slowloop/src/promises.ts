import type { PersonId } from '@yuki/kernel';
import {
  PUBLIC,
  isStalePromise,
  privateTo,
  type MemoryRepository,
  type PersonRepository,
  type PromiseState,
  type PromiseStateRepository,
} from '@yuki/memory';
import type { Visibility } from '@yuki/events';

/** One open promise for the owner's views (the heartbeat, the web, yukictl). */
export type ListedPromise = {
  id: string;
  content: string;
  person: { id: PersonId; name: string } | null;
  createdAt: string;
  status: 'open' | 'waiting_on_other';
  dueAt: string | null;
  progressAt: string;
  heartbeatAt: string | null;
  stale: boolean;
  /** The run that made the promise, when recorded. */
  runId: string | null;
};

/** A promise closed (kept) or dropped lately. */
export type ClosedPromise = {
  id: string;
  content: string;
  person: { id: PersonId; name: string } | null;
  status: 'done' | 'dropped';
  closedAt: string;
  runId: string | null;
};

const sameLabel = (a: Visibility, b: Visibility): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** The run a memory came from, if its sources name one. */
const runOf = (refs: readonly { type: string; id: string }[]): string | null =>
  refs.find((r) => r.type === 'run')?.id ?? null;

/**
 * Promises closed (done) or dropped (archived) since `sinceIso`, newest first,
 * each read in its own compartment like {@link listOpenPromises}.
 */
export function listClosedPromises(
  deps: {
    memories: Pick<MemoryRepository, 'list'>;
    persons: Pick<PersonRepository, 'list'>;
  },
  sinceIso: string,
  limit = 50,
): ClosedPromise[] {
  const out: ClosedPromise[] = [];
  const filter = {
    kinds: ['promise'] as const,
    statuses: ['done', 'archived'] as const,
    updatedSince: sinceIso,
  };
  const push = (
    m: {
      id: string;
      content: string;
      status: string;
      updatedAt: string;
      sourceRefs: { type: string; id: string }[];
    },
    person: ClosedPromise['person'],
  ): void => {
    out.push({
      id: m.id,
      content: m.content,
      person,
      status: m.status === 'done' ? 'done' : 'dropped',
      closedAt: m.updatedAt,
      runId: runOf(m.sourceRefs),
    });
  };
  for (const m of deps.memories.list(PUBLIC, filter)) push(m, null);
  for (const p of deps.persons.list()) {
    const audience = privateTo(p.id);
    for (const m of deps.memories.list(audience, filter))
      if (sameLabel(m.visibility, audience)) push(m, { id: p.id, name: p.displayName });
  }
  return out.sort((a, b) => b.closedAt.localeCompare(a.closedAt)).slice(0, limit);
}

/**
 * Every open promise, oldest first, each read in its own compartment: the
 * public ones, then each person's private ones (a promise is listed under the
 * person whose label it carries exactly). With its state: waiting on someone,
 * due time, last progress (the memory's last change when it has no state yet)
 * and whether it is stale after `staleDays` without progress.
 */
export function listOpenPromises(
  deps: {
    memories: Pick<MemoryRepository, 'list'>;
    persons: Pick<PersonRepository, 'list'>;
    states: Pick<PromiseStateRepository, 'get'>;
  },
  nowMs: number,
  staleDays: number,
): ListedPromise[] {
  const found: {
    id: string;
    content: string;
    person: { id: PersonId; name: string } | null;
    createdAt: string;
    updatedAt: string;
    runId: string | null;
  }[] = [];
  for (const m of deps.memories.list(PUBLIC, { kinds: ['promise'], statuses: ['open'] }))
    found.push({
      id: m.id,
      content: m.content,
      person: null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      runId: runOf(m.sourceRefs),
    });
  for (const p of deps.persons.list()) {
    const audience = privateTo(p.id);
    for (const m of deps.memories.list(audience, { kinds: ['promise'], statuses: ['open'] })) {
      if (!sameLabel(m.visibility, audience)) continue;
      found.push({
        id: m.id,
        content: m.content,
        person: { id: p.id, name: p.displayName },
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        runId: runOf(m.sourceRefs),
      });
    }
  }
  const states = deps.states.get(found.map((f) => f.id));
  return found
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((f) => {
      const st: PromiseState | undefined = states.get(f.id);
      const progressAt = st?.progressAt ?? f.updatedAt;
      return {
        id: f.id,
        content: f.content,
        person: f.person,
        createdAt: f.createdAt,
        status: st?.waitingOnOther === true ? 'waiting_on_other' : 'open',
        dueAt: st?.dueAt ?? null,
        progressAt,
        heartbeatAt: st?.heartbeatAt ?? null,
        // Stale for the owner: no progress for the limit, asked about or not.
        stale: isStalePromise(progressAt, null, nowMs, staleDays),
        runId: f.runId,
      };
    });
}
