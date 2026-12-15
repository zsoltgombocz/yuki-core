import type { Clock, Logger } from '@yuki/kernel';
import {
  createTaint,
  dice,
  normalize,
  unionStatements,
  type MemoryKind,
  type MemoryRecord,
  type MemoryRepository,
  type MergeProposal,
  type MergeProposalRepository,
} from '@yuki/memory';
import { err, ok, type Result } from '@yuki/kernel';
import type { Compartment } from './nightly.js';

/** Activity log notice of the weekly consolidation: counts and the changed ids. */
export type WeeklyNotice =
  | {
      type: 'weekly';
      merged: number;
      proposed: number;
      archived: number;
      rolled: number;
      ids: string[];
    }
  /** One candidate pair in `propose` mode: ids and similarity, never content. */
  | {
      type: 'merge_proposed';
      proposal: string;
      kind: string;
      ids: [string, string];
      similarity: number;
    };

/** Kinds whose near-duplicates are merged (union of statements). */
const MERGE_KINDS: readonly MemoryKind[] = [
  'person_fact',
  'thread',
  'lesson',
  'note',
  'curiosity',
  'self',
];
/** Similarity of whole contents at or above which two entries are near-duplicates. */
export const DUPLICATE_THRESHOLD = 0.85;
const STALE_THREAD_MS = 30 * 86_400_000;
const RECENT_DAYS_MS = 3 * 86_400_000;

/** Dependencies of {@link createWeekly}. */
export type WeeklyDeps = {
  memories: MemoryRepository;
  /** `propose` (default): candidate pairs go to `proposals` for the owner; `apply`: merge now. */
  mergeMode?: 'propose' | 'apply';
  proposals?: Pick<MergeProposalRepository, 'propose'>;
  compartments: () => Compartment[];
  clock: Clock;
  logger: Logger;
  notify: (n: WeeklyNotice) => void;
};

const sameLabel = (a: MemoryRecord, b: MemoryRecord): boolean =>
  JSON.stringify(a.visibility) === JSON.stringify(b.visibility);

/**
 * Weekly consolidation, in code, per compartment: near-duplicate
 * entries of the same kind, person and label are merged into the oldest (the
 * content is the union of their statements, so the repository's no-fact-loss
 * check always passes; the sources are archived with `merged_into`); open
 * threads without an update for 30 days are archived; journal `recent_days`
 * entries older than 3 days are rolled into one episode and archived. Nothing
 * is hard-deleted, every change is a revision, and the activity log lists the ids.
 */
export function createWeekly(deps: WeeklyDeps): { run: () => Promise<string> } {
  return {
    run() {
      const now = deps.clock.now().getTime();
      const ids: string[] = [];
      let merged = 0;
      let proposed = 0;
      const mode = deps.mergeMode ?? 'propose';
      let archived = 0;
      let rolled = 0;
      for (const c of deps.compartments()) {
        const taint = createTaint(c.audience);
        // Only entries labelled exactly as this compartment (others belong to another run).
        const own = (m: MemoryRecord): boolean =>
          JSON.stringify(m.visibility) === JSON.stringify(c.audience);

        // 1. Near-duplicates.
        const live = deps.memories
          .list(c.audience, { kinds: MERGE_KINDS, statuses: ['open', 'done'] })
          .filter(own);
        const used = new Set<string>();
        for (const target of live) {
          if (used.has(target.id)) continue;
          const dups = live.filter(
            (m) =>
              m.id !== target.id &&
              !used.has(m.id) &&
              m.kind === target.kind &&
              m.personId === target.personId &&
              sameLabel(m, target) &&
              dice(normalize(m.content), normalize(target.content)) >= DUPLICATE_THRESHOLD,
          );
          if (dups.length === 0) continue;
          if (mode === 'propose') {
            for (const d of dups) {
              const similarity = dice(normalize(d.content), normalize(target.content));
              const p = deps.proposals?.propose({
                kind: target.kind,
                targetId: target.id,
                sourceId: d.id,
                similarity,
                visibility: target.visibility,
              });
              if (p) {
                proposed++;
                deps.notify({
                  type: 'merge_proposed',
                  proposal: p.id,
                  kind: target.kind,
                  ids: [target.id, d.id],
                  similarity: p.similarity,
                });
              }
            }
            used.add(target.id);
            for (const d of dups) used.add(d.id);
            continue;
          }
          const content = unionStatements([
            target.content,
            ...dups.map((d) => d.content),
          ]).statements.join('\n');
          const r = deps.memories.merge(
            target.id,
            dups.map((d) => d.id),
            { content },
            c.audience,
            taint,
            { reason: 'weekly consolidation: near-duplicates' },
          );
          if (!r.ok) {
            deps.logger.warn({ target: target.id, code: r.error.code }, 'weekly merge refused');
            continue;
          }
          used.add(target.id);
          for (const d of dups) used.add(d.id);
          merged += dups.length;
          ids.push(target.id, ...dups.map((d) => d.id));
        }

        // 2. Stale threads.
        for (const t of deps.memories
          .list(c.audience, { kinds: ['thread'], statuses: ['open'] })
          .filter(own)) {
          if (now - Date.parse(t.updatedAt) < STALE_THREAD_MS) continue;
          const r = deps.memories.update(t.id, { status: 'archived' }, c.audience, taint, {
            reason: 'weekly consolidation: no update for 30 days',
          });
          if (r.ok) {
            archived++;
            ids.push(t.id);
          }
        }

        // 3. Old recent_days into one episode.
        const old = deps.memories
          .list(c.audience, { kinds: ['journal'], section: 'recent_days', statuses: ['open'] })
          .filter(own)
          .filter((j) => now - Date.parse(j.createdAt) >= RECENT_DAYS_MS);
        if (old.length > 0) {
          const content = old.map((j) => `${j.createdAt.slice(0, 10)}: ${j.content}`).join('\n');
          const w = deps.memories.write(
            {
              kind: 'episode',
              content,
              title: `days ${old[0]?.createdAt.slice(0, 10) ?? ''} – ${old.at(-1)?.createdAt.slice(0, 10) ?? ''}`,
              ...(c.person ? { personId: c.person.id } : {}),
            },
            taint,
          );
          if (w.ok) {
            ids.push(w.value.id);
            for (const j of old) {
              const r = deps.memories.update(j.id, { status: 'archived' }, c.audience, taint, {
                reason: `weekly consolidation: rolled into episode ${w.value.id}`,
              });
              if (r.ok) {
                rolled++;
                ids.push(j.id);
              }
            }
          }
        }
      }
      deps.notify({ type: 'weekly', merged, proposed, archived, rolled, ids });
      return Promise.resolve(
        `merged ${String(merged)}, archived ${String(archived)}, rolled ${String(rolled)}`,
      );
    },
  };
}

/** Why a proposal could not be applied. */
export type ApplyMergeError = {
  code: 'proposal_not_found' | 'proposal_decided' | 'stale' | 'merge_refused';
  message: string;
};

/**
 * Apply one proposed merge (`yukictl merges apply`): the source is merged
 * into the target with the union of their current statements, in the
 * proposal's compartment. An entry that is gone or archived makes the
 * proposal `stale`.
 */
export function applyMergeProposal(
  deps: {
    memories: MemoryRepository;
    proposals: Pick<MergeProposalRepository, 'get' | 'decide'>;
  },
  id: string,
): Result<MergeProposal, ApplyMergeError> {
  const p = deps.proposals.get(id);
  if (!p) return err({ code: 'proposal_not_found', message: `no proposal ${id}` });
  if (p.status !== 'open')
    return err({ code: 'proposal_decided', message: `proposal ${id} is already ${p.status}` });
  const target = deps.memories.get(p.targetId, p.visibility);
  const source = deps.memories.get(p.sourceId, p.visibility);
  if (!target || !source || target.status === 'archived' || source.status === 'archived') {
    deps.proposals.decide(id, 'stale');
    return err({
      code: 'stale',
      message: 'an entry of the pair is gone or archived; marked stale',
    });
  }
  const content = unionStatements([target.content, source.content]).statements.join('\n');
  const r = deps.memories.merge(
    target.id,
    [source.id],
    { content },
    p.visibility,
    createTaint(p.visibility),
    { reason: `merge proposal ${id} applied by the owner` },
  );
  if (!r.ok) return err({ code: 'merge_refused', message: `${r.error.code}: ${r.error.message}` });
  deps.proposals.decide(id, 'applied');
  return ok({ ...p, status: 'applied' });
}
