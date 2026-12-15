import { join } from 'node:path';
import { createIdGenerator, createSystemClock, type Config } from '@yuki/kernel';
import { createMemoryRepository, createMergeProposalRepository, openDatabase } from '@yuki/memory';
import { applyMergeProposal } from '@yuki/slowloop';

const preview = (s: string | undefined): string =>
  s === undefined ? '(gone)' : s.replace(/\s+/g, ' ').slice(0, 100);

/**
 * `yukictl merges list | apply <id…> | reject <id…>` (* `merge_mode: propose`): the owner reviews the weekly near-duplicate pairs.
 * yukictl is the owner's local tool, so the list shows both contents.
 */
export function mergesCommand(config: Config, args: string[], out: (l: string) => void): number {
  const [sub, ...ids] = args;
  const clock = createSystemClock();
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const gen = createIdGenerator({ clock });
    const proposals = createMergeProposalRepository(db, { clock, ids: gen });
    const memories = createMemoryRepository(db, { clock, ids: gen });
    if (sub === 'list') {
      const open = proposals.list('open');
      if (open.length === 0) out('no open merge proposals');
      for (const p of open) {
        out(
          `${p.id}  ${p.kind}  similarity ${p.similarity.toFixed(3)}  (${p.createdAt.slice(0, 10)})`,
        );
        out(`  keep:  ${p.targetId}  ${preview(memories.get(p.targetId, p.visibility)?.content)}`);
        out(`  merge: ${p.sourceId}  ${preview(memories.get(p.sourceId, p.visibility)?.content)}`);
      }
      return 0;
    }
    if ((sub === 'apply' || sub === 'reject') && ids.length > 0) {
      let failed = 0;
      for (const id of ids) {
        if (sub === 'reject') {
          const p = proposals.get(id);
          if (p?.status !== 'open') {
            out(`${id}: ${p ? `already ${p.status}` : 'no such proposal'}`);
            failed++;
            continue;
          }
          proposals.decide(id, 'rejected');
          out(`${id}: rejected (it will not be proposed again)`);
          continue;
        }
        const r = applyMergeProposal({ memories, proposals }, id);
        if (r.ok) out(`${id}: merged ${r.value.sourceId} into ${r.value.targetId} (revertible)`);
        else {
          failed++;
          out(`${id}: ${r.error.message}`);
        }
      }
      return failed > 0 ? 1 : 0;
    }
    out('usage: yukictl merges list | apply <id…> | reject <id…>');
    return 2;
  } finally {
    db.close();
  }
}
