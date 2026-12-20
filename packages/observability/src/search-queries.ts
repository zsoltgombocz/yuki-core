import { toFtsQuery } from '@yuki/memory';
import type { GlobalSearchHit, GlobalSearchResult, MemoryItem } from './contracts.js';
import { labelOf, queryMemories } from './memory-queries.js';
import { likeArg, queryTurns, type QueryContext } from './queries.js';

/**
 * The owner's global search: people, memories, messages, promises, runs and
 * mind nodes in one call, each group capped. Full-text search where the
 * database has an index (memories, messages), an escaped LIKE elsewhere.
 */

const SNIPPET = 200;
const TITLE = 80;

const cut = (s: string, n: number): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

const EMPTY: GlobalSearchResult = {
  people: [],
  memories: [],
  messages: [],
  promises: [],
  runs: [],
  mindNodes: [],
};

const memoryHit = (m: MemoryItem): GlobalSearchHit => ({
  id: m.id,
  kind: m.kind,
  title: m.title ?? cut(m.content, TITLE),
  snippet: cut(m.content, SNIPPET),
  personId: m.personId,
  personName: m.personName,
  when: m.updatedAt,
  visibility: m.visibility,
  runId: null,
});

/** Search everything for `q`; at most `limit` hits per group. */
export function globalSearch(
  ctx: QueryContext,
  q: string | undefined,
  limit: number,
): GlobalSearchResult {
  const text = q?.trim().slice(0, 200) ?? '';
  if (text === '') return EMPTY;
  const db = ctx.db;
  const like = likeArg(text);
  const fts = toFtsQuery(text);

  const people = db
    .prepare<[string, string, number], { id: string; display_name: string; heard: string | null }>(
      `SELECT p.id, p.display_name,
         (SELECT max(ts) FROM messages m WHERE m.person_id = p.id AND m.role = 'user') AS heard
       FROM persons p WHERE p.display_name LIKE ? ESCAPE '\\' OR p.id LIKE ? ESCAPE '\\'
       ORDER BY p.display_name LIMIT ?`,
    )
    .all(like, like, limit)
    .map((p): GlobalSearchHit => ({
      id: p.id,
      kind: 'person',
      title: p.display_name,
      snippet: p.id,
      personId: p.id,
      personName: p.display_name,
      when: p.heard,
      visibility: null,
      runId: null,
    }));

  const memories = queryMemories(db, { q: text, excludeKinds: ['promise'] }, 0, limit).map(
    memoryHit,
  );
  const promises = queryMemories(db, { q: text, kind: 'promise' }, 0, limit).map(memoryHit);

  const messages =
    fts === undefined
      ? []
      : db
          .prepare<
            [string, number],
            {
              id: string;
              role: string;
              person_id: string | null;
              person_name: string | null;
              channel: string;
              text: string;
              ts: string;
              visibility_json: string;
              run_id: string | null;
            }
          >(
            `SELECT m.id, m.role, m.person_id, p.display_name AS person_name, m.channel, m.text, m.ts,
               m.visibility_json, m.run_id
             FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
             LEFT JOIN persons p ON p.id = m.person_id
             WHERE messages_fts MATCH ? ORDER BY bm25(messages_fts) ASC, m.ts DESC LIMIT ?`,
          )
          .all(fts, limit)
          .map((m): GlobalSearchHit => {
            const lane = ctx.laneName(m.channel);
            return {
              id: m.id,
              kind: m.role,
              title: `${lane.platform} ${lane.name}`,
              snippet: cut(m.text, SNIPPET),
              personId: m.person_id,
              personName: m.person_name,
              when: m.ts,
              visibility: labelOf(m.visibility_json),
              runId: m.run_id,
            };
          });

  // A run id finds its run first; then runs whose question, reply or error match.
  const taint = db.prepare<[string], { taint_json: string }>(
    'SELECT taint_json FROM runs WHERE id = ?',
  );
  const exact = taint.get(text) ? queryTurns(ctx, { runIds: [text] }, 1).map((r) => r.summary) : [];
  const matched = queryTurns(ctx, { q: text }, limit).map((r) => r.summary);
  const runs = [...exact, ...matched.filter((r) => r.runId !== text)]
    .slice(0, limit)
    .map((r): GlobalSearchHit => ({
      id: r.runId,
      kind: r.kind,
      title: r.question ?? `${r.kind} ${r.laneName}`,
      snippet: r.reply ?? r.error,
      personId: r.person,
      personName: r.personName ?? null,
      when: r.startedAt,
      visibility: labelOf(taint.get(r.runId)?.taint_json ?? ''),
      runId: r.runId,
    }));

  const mindNodes = db
    .prepare<
      [string, string, number],
      {
        id: string;
        type: string;
        title: string;
        body: string;
        person_id: string | null;
        person_name: string | null;
        updated_at: string;
        visibility_json: string;
      }
    >(
      `SELECT n.id, n.type, n.title, n.body, n.person_id, p.display_name AS person_name, n.updated_at,
         n.visibility_json
       FROM mind_nodes n LEFT JOIN persons p ON p.id = n.person_id
       WHERE n.title LIKE ? ESCAPE '\\' OR n.body LIKE ? ESCAPE '\\'
       ORDER BY n.last_touched_at DESC LIMIT ?`,
    )
    .all(like, like, limit)
    .map((n): GlobalSearchHit => ({
      id: n.id,
      kind: n.type,
      title: n.title,
      snippet: n.body !== '' ? cut(n.body, SNIPPET) : null,
      personId: n.person_id,
      personName: n.person_name,
      when: n.updated_at,
      visibility: labelOf(n.visibility_json),
      runId: null,
    }));

  return { people, memories, messages, promises, runs, mindNodes };
}
