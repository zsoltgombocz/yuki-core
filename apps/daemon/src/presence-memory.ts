import type { Config, Clock, Logger, PersonId } from '@yuki/kernel';
import { localDayKey } from '@yuki/kernel';
import type { PresenceActivity } from '@yuki/adapters-discord';
import { PUBLIC, createTaint, type Db, type MemoryRepository } from '@yuki/memory';
import type { MindLoop } from '@yuki/slowloop';

/** What is remembered of one activity: its kind and a name worth talking about. */
export function presenceKey(a: PresenceActivity): { kind: string; name: string } | undefined {
  const clip = (s: string) => s.trim().slice(0, 80);
  switch (a.type) {
    case 'playing':
    case 'watching':
    case 'competing':
      return a.name.trim() !== '' ? { kind: a.type, name: clip(a.name) } : undefined;
    case 'listening': {
      // The artist says more about someone than one track.
      const who = a.state ?? a.details ?? a.name;
      return who.trim() !== '' ? { kind: 'listening', name: clip(who) } : undefined;
    }
    case 'streaming':
      return { kind: 'streaming', name: clip(a.name) };
    case 'custom':
      return undefined;
  }
}

const VERB: Readonly<Record<string, string>> = {
  playing: 'plays',
  watching: 'watches',
  competing: 'competes in',
  listening: 'listens to',
  streaming: 'streams on',
};

/** Presence of people she knows, remembered by the day (never times). */
export interface PresenceMemory {
  /** A presence update of someone who did not opt out. */
  observe(personId: PersonId, name: string, activities: readonly PresenceActivity[]): void;
  /** `!presence off`: their days are deleted and the facts from them archived. */
  forget(personId: PersonId): void;
  /** Hourly: delete old days, write or refresh the facts, archive the stale ones. */
  digest(): string;
}

/**
 * Create the {@link PresenceMemory}. Only for people she knows (at least
 * `min_messages` messages from them, or a page about them): each day keeps
 * what they played, watched, streamed or listened to, without any time. A
 * name seen on `fact_after_days` days becomes a public fact (Discord presence
 * is public) like "Taylor plays Hades (seen on 5 of the last 30 days)"; a name
 * new for someone becomes a weak spark for her mind.
 */
export function createPresenceMemory(deps: {
  db: Db;
  memories: Pick<MemoryRepository, 'list' | 'write' | 'update'>;
  config: Config['discord']['presence']['remember'];
  clock: Clock;
  timezone: string;
  spark?: MindLoop['spark'];
  /**
   * Someone whose listening is private (the owner while music is on): it is
   * never kept here, and what was kept before (days, public facts) is removed
   * when this is created, so no earlier listening keeps turning into public facts.
   */
  privateListening?: PersonId | undefined;
  logger: Logger;
}): PresenceMemory {
  const cfg = deps.config;
  const privateListening = deps.privateListening;
  const messagesFrom = deps.db.prepare<[string], { n: number }>(
    "SELECT count(*) AS n FROM messages WHERE person_id = ? AND role = 'user'",
  );
  const hasPage = deps.db.prepare<[string], { n: number }>(
    "SELECT count(*) AS n FROM memories WHERE person_id = ? AND kind = 'person_page' AND status != 'deleted'",
  );
  const insert = deps.db.prepare(
    'INSERT OR IGNORE INTO presence_days (person_id, day, kind, name) VALUES (?, ?, ?, ?)',
  );
  const seenBefore = deps.db.prepare<[string, string, string, string], { n: number }>(
    'SELECT count(*) AS n FROM presence_days WHERE person_id = ? AND kind = ? AND name = ? AND day < ?',
  );
  const known = new Map<string, { at: number; ok: boolean }>();
  let received = 0;
  const isKnown = (personId: string): boolean => {
    const c = known.get(personId);
    const now = deps.clock.nowMs();
    if (c && now - c.at < 3_600_000) return c.ok;
    const ok =
      (messagesFrom.get(personId)?.n ?? 0) >= cfg.min_messages ||
      (hasPage.get(personId)?.n ?? 0) > 0;
    known.set(personId, { at: now, ok });
    return ok;
  };
  const titleOf = (kind: string, name: string) => `presence:${kind}:${name}`;
  const presenceFacts = (personId: string) =>
    deps.memories
      .list(PUBLIC, { kinds: ['person_fact'], personId, statuses: ['open'], limit: 200 })
      .filter((m) => m.title?.startsWith('presence:') === true);

  if (privateListening !== undefined) {
    deps.db
      .prepare("DELETE FROM presence_days WHERE person_id = ? AND kind = 'listening'")
      .run(privateListening);
    for (const m of presenceFacts(privateListening))
      if (m.title?.startsWith('presence:listening:') === true)
        deps.memories.update(m.id, { status: 'archived' }, PUBLIC, createTaint(PUBLIC));
  }
  const isPrivate = (personId: string, kind: string): boolean =>
    kind === 'listening' && personId === privateListening;

  return {
    observe(personId, name, activities) {
      received++;
      if (!cfg.enabled || !isKnown(personId)) return;
      const day = localDayKey(deps.clock.now(), deps.timezone);
      for (const a of activities) {
        const k = presenceKey(a);
        if (!k || isPrivate(personId, k.kind)) continue;
        const r = insert.run(personId, day, k.kind, k.name);
        // Something new for them (not seen in the kept days): a weak spark for her mind.
        if (r.changes > 0 && (seenBefore.get(personId, k.kind, k.name, day)?.n ?? 0) === 0)
          deps.spark?.({
            kind: 'presence',
            text: `${name} ${VERB[k.kind] ?? 'is into'} ${k.name} now`,
            strength: 0.4,
            audience: PUBLIC,
            personId,
          });
      }
    },
    forget(personId) {
      deps.db.prepare('DELETE FROM presence_days WHERE person_id = ?').run(personId);
      for (const m of presenceFacts(personId))
        deps.memories.update(m.id, { status: 'archived' }, PUBLIC, createTaint(PUBLIC));
    },
    digest() {
      const today = localDayKey(deps.clock.now(), deps.timezone);
      const oldest = localDayKey(
        new Date(deps.clock.nowMs() - cfg.keep_days * 86_400_000),
        deps.timezone,
      );
      const pruned = deps.db.prepare('DELETE FROM presence_days WHERE day < ?').run(oldest).changes;
      const rows = deps.db
        .prepare<[], { person_id: string; kind: string; name: string; days: number }>(
          'SELECT person_id, kind, name, count(*) AS days FROM presence_days GROUP BY person_id, kind, name',
        )
        .all()
        .filter((r) => !isPrivate(r.person_id, r.kind));
      // Everyone with days or with facts from earlier days (those may need archiving).
      const withFacts = deps.db
        .prepare<[], { person_id: string }>(
          "SELECT DISTINCT person_id FROM memories WHERE kind = 'person_fact' AND status = 'open' AND title LIKE 'presence:%' AND person_id IS NOT NULL",
        )
        .all()
        .map((r) => r.person_id);
      const people = new Set([...rows.map((r) => r.person_id), ...withFacts]);
      let written = 0;
      for (const personId of people) {
        const facts = new Map(presenceFacts(personId).map((m) => [m.title ?? '', m]));
        const live = new Set<string>();
        for (const r of rows.filter(
          (x) => x.person_id === personId && x.days >= cfg.fact_after_days,
        )) {
          const title = titleOf(r.kind, r.name);
          live.add(title);
          const content = `${VERB[r.kind] ?? 'is into'} ${r.name} (seen on ${String(r.days)} of the last ${String(cfg.keep_days)} days)`;
          const old = facts.get(title);
          if (old) {
            if (old.content !== content)
              deps.memories.update(old.id, { content }, PUBLIC, createTaint(PUBLIC));
          } else {
            const w = deps.memories.write(
              { kind: 'person_fact', personId, title, content },
              createTaint(PUBLIC),
            );
            if (w.ok) written++;
          }
        }
        for (const [title, m] of facts)
          if (!live.has(title))
            deps.memories.update(m.id, { status: 'archived' }, PUBLIC, createTaint(PUBLIC));
      }
      // Only counts: never what anyone is doing.
      deps.logger.info(
        { received, pruned, facts_written: written, today },
        'presence updates received',
      );
      const label = `${String(received)} updates, ${String(written)} new facts`;
      received = 0;
      return label;
    },
  };
}
