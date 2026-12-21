import { createIdGenerator, type Clock } from '@yuki/kernel';
import { createProductionRepository, type Db, type Production } from '@yuki/memory';
import type { ProductionDetail, ProductionList } from './contracts.js';

type Repo = ReturnType<typeof createProductionRepository>;

const summary = (repo: Repo, p: Production): ProductionList['items'][number] => ({
  id: p.id,
  projectId: p.projectId,
  title: p.title,
  pitch: p.pitch,
  format: p.format,
  state: p.state,
  revision: p.revision,
  approvedRevision: p.approvedRevision,
  failure: p.failure,
  costUsd: repo.costUsd(p.id),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const source = (s: Production['sources'][number]) => ({
  id: s.id,
  url: s.url,
  title: s.title,
  accessedAt: s.accessedAt ?? null,
  note: s.note,
});

/** Productions newest first, with the format mix of the last 30 and the owner's target mix. */
export function listProductions(
  db: Db,
  clock: Clock,
  targetMix: Record<string, number> | null,
): ProductionList {
  const repo = createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const recent = repo.recentFormats(30);
  const mix: Record<string, number> = {};
  for (const f of recent) mix[f] = (mix[f] ?? 0) + 1 / recent.length;
  return {
    items: repo.list({ limit: 200 }).map((p) => summary(repo, p)),
    formatMix: mix,
    targetMix,
  };
}

/** One production with every revision (package, fact check, filters) and every state change. */
export function productionDetail(db: Db, clock: Clock, id: string): ProductionDetail | undefined {
  const repo = createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const p = repo.get(id);
  if (!p) return undefined;
  return {
    production: {
      ...summary(repo, p),
      note: p.note,
      research: p.research,
      sources: p.sources.map(source),
      origin: p.origin,
    },
    revisions: repo.revisions(id).map((r) => ({
      revision: r.revision,
      createdAt: r.createdAt,
      runId: r.runId,
      package: {
        ...r.package,
        scenes: r.package.scenes.map((s) => ({ ...s, seconds: s.seconds ?? null })),
        targetSeconds: r.package.targetSeconds ?? null,
        sources: r.package.sources.map(source),
      },
      check: r.check,
      filter: r.filter,
    })),
    events: repo.events(id),
  };
}
