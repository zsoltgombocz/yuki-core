import type { Config, MemoryId } from '@yuki/kernel';
import type {
  Audience,
  EmbeddingStore,
  MemoryKind,
  MemoryRecord,
  MemoryRepository,
} from '@yuki/memory';

/** Memory kinds recall searches. Messages are searched separately. */
export const RECALL_KINDS = [
  'episode',
  'segment',
  'note',
  'journal',
  'person_fact',
  'thread',
  'lesson',
  'self',
] as const satisfies readonly MemoryKind[];

/** A raw recall candidate from an index. `relevance` is in (0, 1], higher is better. */
export type RecallCandidate = { memory: MemoryRecord; relevance: number };

/**
 * Search backend for recall: full-text search, and with a query vector the
 * semantic index too ({@link createHybridRecallIndex}).
 */
export interface RecallIndex {
  search(
    audience: Audience,
    terms: string[],
    opts: { excludeIds: readonly MemoryId[]; limit: number; vector?: Float32Array },
  ): RecallCandidate[];
}

/**
 * Full-text and semantic recall together. A memory found by both scores
 * higher than by either (`1 − (1 − words)(1 − meaning)`); the meaning score is
 * the similarity above `minSimilarity`, stretched to (0, 1]. Without a query
 * vector it is the full-text index alone. Vectors are only compared for
 * memories the audience may see.
 */
export function createHybridRecallIndex(deps: {
  fts: RecallIndex;
  vectors: Pick<EmbeddingStore, 'search'>;
  memories: Pick<MemoryRepository, 'get'>;
  model: string;
  minSimilarity: number;
}): RecallIndex {
  return {
    search(audience, terms, opts) {
      const words = deps.fts.search(audience, terms, opts);
      if (opts.vector === undefined) return words;
      const hits = deps.vectors.search(audience, deps.model, opts.vector, {
        kinds: RECALL_KINDS,
        excludeIds: opts.excludeIds,
        limit: opts.limit,
        minSimilarity: deps.minSimilarity,
      });
      const span = Math.max(1 - deps.minSimilarity, Number.EPSILON);
      const byId = new Map(words.map((c) => [c.memory.id, c]));
      for (const h of hits) {
        const meaning = Math.max((h.similarity - deps.minSimilarity) / span, Number.EPSILON);
        const known = byId.get(h.id);
        if (known) {
          byId.set(h.id, {
            memory: known.memory,
            relevance: 1 - (1 - known.relevance) * (1 - meaning),
          });
          continue;
        }
        const memory = deps.memories.get(h.id, audience);
        if (memory) byId.set(h.id, { memory, relevance: meaning });
      }
      return [...byId.values()].sort((a, b) => b.relevance - a.relevance).slice(0, opts.limit);
    },
  };
}

/** FTS5-backed {@link RecallIndex}: bm25 normalized to (0, 1] against the best hit. */
export function createFtsRecallIndex(memories: Pick<MemoryRepository, 'search'>): RecallIndex {
  return {
    search(audience, terms, opts) {
      if (terms.length === 0) return [];
      const hits = memories.search(audience, terms.join(' '), {
        kinds: RECALL_KINDS,
        // Archived entries (merged away, or an earlier persona's) are not recalled.
        statuses: ['open', 'done'],
        excludeIds: opts.excludeIds,
        limit: opts.limit,
      });
      // bm25() is negative; more negative is better.
      const best = Math.max(...hits.map((h) => -h.rank), Number.EPSILON);
      return hits.map((h) => ({
        memory: h.memory,
        relevance: Math.max(-h.rank, 0) / best || Number.EPSILON,
      }));
    },
  };
}

const STOPWORDS = new Set(
  (
    'a an and are as at be been but by can could did do does doing for from had has have he her hers him his how i if in ' +
    'into is it its just me my no not of on or our ours she so some than that the their them then there these they this ' +
    'to too us very was we were what when where which who whom why will with would you your yours yeah yes ok okay hey hi ' +
    'hello yuki lol im dont cant about also really much more any all one get got go going like know think want ' +
    // common Hungarian function words
    'az egy és hogy nem is de meg már még csak volt van lesz ez azt ezt mit mi ki te én ő mert vagy ha akkor most nagyon ' +
    'igen nincs itt ott szia'
  ).split(' '),
);

/**
 * Query terms from a turn: lowercase word tokens without
 * stopwords; short tokens are dropped unless they are numbers. Order is kept.
 */
export function extractTerms(text: string, extra: readonly string[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const source of [text, ...extra]) {
    for (const raw of source.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
      const isNumber = /^\p{N}+$/u.test(raw);
      if (STOPWORDS.has(raw) || (!isNumber && raw.length < 3)) continue;
      if (seen.has(raw)) continue;
      seen.add(raw);
      out.push(raw);
    }
  }
  return out.slice(0, 24);
}

/** `0.5^(age / halfLife)`. */
export function recency(ageMs: number, halfLifeDays = 14): number {
  return 0.5 ** (Math.max(0, ageMs) / (halfLifeDays * 86_400_000));
}

function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Jaccard similarity of normalized word sets. */
export function jaccard(a: string, b: string): number {
  const sa = tokenSet(a);
  const sb = tokenSet(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** A scored recall item. */
export type RecallItem = { memory: MemoryRecord; score: number };

/**
 * Score, sort and de-duplicate candidates:
 * `relevance × recency × kind_weight`; near-identical texts (Jaccard > 0.8)
 * keep only the best.
 */
export function rankRecall(
  candidates: RecallCandidate[],
  nowMs: number,
  weights: Config['context']['kind_weights'],
): RecallItem[] {
  const scored = candidates.map((c) => {
    const kw = (weights as Record<string, number | undefined>)[c.memory.kind] ?? 1;
    const age = nowMs - Date.parse(c.memory.updatedAt);
    return { memory: c.memory, score: c.relevance * recency(age) * kw };
  });
  scored.sort((a, b) => b.score - a.score || (a.memory.id < b.memory.id ? -1 : 1));
  const kept: RecallItem[] = [];
  const ids = new Set<string>();
  for (const s of scored) {
    if (ids.has(s.memory.id)) continue;
    if (kept.some((k) => jaccard(k.memory.content, s.memory.content) > 0.8)) continue;
    ids.add(s.memory.id);
    kept.push(s);
  }
  return kept;
}
