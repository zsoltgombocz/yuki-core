import { createIdGenerator, type Clock } from '@yuki/kernel';
import {
  CONTENT_ATTENTION,
  CONTENT_STATUSES,
  createContentOwnerDesk,
  createContentDeskRecords,
  createContentRepository,
  createMindRepository,
  createXStore,
  type ContentItem,
  type ContentKind,
  type ContentStatus,
  type Db,
} from '@yuki/memory';
import type { ContentDetail, ContentList, ContentSummary } from './contracts.js';

type Repo = ReturnType<typeof createContentRepository>;
type Records = ReturnType<typeof createContentDeskRecords>;

/** Ids are generated only by writes; these reads never write. */
const repos = (db: Db, clock: Clock) => {
  const deps = { clock, ids: createIdGenerator({ clock }) };
  return {
    repo: createContentRepository(db, deps),
    desk: createContentOwnerDesk(db, deps),
    mind: createMindRepository(db, deps),
    records: createContentDeskRecords(db, deps),
  };
};

type Metrics = ReturnType<ReturnType<typeof createXStore>['metricsOf']>;

/** The numbers of one publication's post, when they were read (audience data). */
const metricsFor = (
  metrics: Metrics,
  url: string,
): ContentSummary['publications'][number]['metrics'] => {
  const m = metrics.find((r) => url.includes(`/status/${r.postId}`));
  if (!m) return null;
  return {
    status: m.status,
    impressions: m.metrics?.impressions ?? null,
    likes: m.metrics?.likes ?? 0,
    reposts: m.metrics?.reposts ?? 0,
    replies: m.metrics?.replies ?? 0,
    quotes: m.metrics?.quotes ?? 0,
    bookmarks: m.metrics?.bookmarks ?? null,
    fetchedAt: m.fetchedAt,
  };
};

const summary = (
  repo: Repo,
  records: Records,
  i: ContentItem,
  metrics: Metrics = [],
): ContentSummary => ({
  id: i.id,
  kind: i.kind,
  platforms: i.platforms,
  title: i.title,
  pitch: i.pitch,
  status: i.status,
  origin: i.origin,
  source: { type: i.source.type, nodeId: i.source.ref },
  label: i.visibility.kind,
  currentVersion: i.currentVersion,
  attention: CONTENT_ATTENTION.includes(i.status),
  costUsd: repo.costUsd(i.id),
  productionId: i.productionId,
  publications: repo.publications(i.id, i.visibility).map((p) => ({
    platform: p.platform,
    url: p.url,
    at: p.at,
    metrics: metricsFor(metrics, p.url),
  })),
  targetUrl: i.targetUrl,
  plannedFor: records.planOf(i.id),
  image: records.imageOf(i.id),
  createdAt: i.createdAt,
  updatedAt: i.updatedAt,
});

/**
 * The owner's list of every content item (every compartment, each with its
 * label), newest change first, and the counts per status of every item.
 */
export function listContent(
  db: Db,
  clock: Clock,
  q: {
    status?: ContentStatus | undefined;
    kind?: ContentKind | undefined;
    limit?: number | undefined;
  },
): ContentList {
  const { repo, records } = repos(db, clock);
  const all = repo.listAll(CONTENT_STATUSES).reverse();
  const counts = Object.fromEntries(CONTENT_STATUSES.map((s) => [s, 0])) as Record<
    ContentStatus,
    number
  >;
  for (const i of all) counts[i.status]++;
  return {
    items: all
      .filter(
        (i) =>
          (q.status === undefined || i.status === q.status) &&
          (q.kind === undefined || i.kind === q.kind),
      )
      .slice(0, q.limit ?? 200)
      .map((i) => summary(repo, records, i, createXStore(db, { clock }).metricsOf(i.id))),
    counts,
  };
}

/** One item with every version and its checks, the approvals, the history and the owner's actions. */
export function contentDetail(db: Db, clock: Clock, id: string): ContentDetail | undefined {
  const { repo, desk, mind, records } = repos(db, clock);
  const label = mind.labelOf(id);
  const item = label ? repo.get(id, label) : undefined;
  if (!item) return undefined;
  const links = mind.edgesOf([id], item.visibility).flatMap((e) => {
    const other = e.fromId === id ? e.toId : e.fromId;
    const otherLabel = mind.labelOf(other);
    const n = otherLabel ? mind.get(other, otherLabel) : undefined;
    return n ? [{ nodeId: n.id, type: n.type, title: n.title, edge: e.kind }] : [];
  });
  return {
    item: {
      ...summary(repo, records, item, createXStore(db, { clock }).metricsOf(item.id)),
      links,
    },
    versions: repo.versions(id, item.visibility).map((v) => ({
      id: v.id,
      n: v.n,
      author: v.author,
      label: v.visibility.kind,
      posts: v.body.posts.map((p) => ({ text: p.text })),
      targetUrl: v.body.targetUrl,
      imageBrief: v.body.imageBrief,
      hash: v.hash,
      checks: v.checks,
      createdAt: v.createdAt,
      runId: v.runId,
    })),
    approvals: repo.approvals(id, item.visibility).map((a) => ({
      id: a.id,
      versionId: a.versionId,
      hash: a.hash,
      at: a.at,
      revokedAt: a.revokedAt,
    })),
    events: repo.events(id, item.visibility),
    allowed: desk.allowed(id),
  };
}

/** The picture the owner attached to an item (its type and bytes), or undefined. */
export function contentImage(
  db: Db,
  clock: Clock,
  id: string,
): { mime: string; bytes: Buffer } | undefined {
  const { mind, records } = repos(db, clock);
  if (!mind.labelOf(id)) return undefined;
  const img = records.imageBytes(id);
  return img ? { mime: img.mime, bytes: img.bytes } : undefined;
}
