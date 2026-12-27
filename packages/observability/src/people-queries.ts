import { readMindNodes } from './mind2-queries.js';
import { effectiveOutreach, personSettingsSchema } from '@yuki/memory';
import type { OpenPromiseItem, PersonDetail, PersonSummary } from './contracts.js';
import { labelOf, queryMemories } from './memory-queries.js';
import { queryTurns, type QueryContext } from './queries.js';

/**
 * People for the owner's API: who Yuki knows, how recently they talked, and
 * what she keeps about them (every compartment, each item with its label).
 */

type PersonRow = { id: string; display_name: string; settings_json: string };

const RECENT_RUNS = 20;
const FACTS = 50;

const settingsOf = (text: string) => {
  try {
    const r = personSettingsSchema.safeParse(JSON.parse(text));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
};

/** The DM lanes of a person: lanes with `:dm:` where they wrote or a run was about them. */
const DM_LANES = `SELECT channel FROM messages WHERE person_id = ? AND channel LIKE '%:dm:%'
  UNION SELECT lane FROM runs WHERE person_id = ? AND lane LIKE '%:dm:%'`;

function summarize(
  ctx: QueryContext,
  p: PersonRow,
  promises: OpenPromiseItem[] | undefined,
): PersonSummary {
  const db = ctx.db;
  const one = (sql: string, ...args: string[]): number =>
    db.prepare<string[], { n: number }>(sql).get(...args)?.n ?? 0;
  const open = (kind: string): number =>
    one(
      "SELECT count(*) AS n FROM memories WHERE person_id = ? AND kind = ? AND status = 'open'",
      p.id,
      kind,
    );
  const lastDmAt =
    db
      .prepare<[string, string], { at: string | null }>(
        `SELECT max(ts) AS at FROM messages WHERE channel IN (${DM_LANES})`,
      )
      .get(p.id, p.id)?.at ?? null;
  const lastHeardAt =
    db
      .prepare<[string], { at: string | null }>(
        "SELECT max(ts) AS at FROM messages WHERE person_id = ? AND role = 'user'",
      )
      .get(p.id)?.at ?? null;
  const owner = ctx.ownerId;
  return {
    id: p.id,
    name: p.display_name,
    isOwner: owner !== undefined && p.id === owner,
    outreach: effectiveOutreach(settingsOf(p.settings_json), p.id, owner ?? ''),
    lastDmAt,
    lastHeardAt,
    counts: {
      openThreads: open('thread'),
      openPromises: promises
        ? promises.filter((x) => x.person?.id === p.id).length
        : open('promise'),
      curiosities: open('curiosity'),
      facts: open('person_fact'),
    },
    mindNodes: one('SELECT count(*) AS n FROM mind_nodes WHERE person_id = ?', p.id),
    liveNodes: liveNodeCounts(db, p.id),
  };
}

const ENDED = new Set([
  'delivered',
  'closed',
  'dropped',
  'merged',
  'acknowledged',
  'expired',
  'answered',
  'resolved',
  'wontfix',
  'archived',
]);

/** Live mind nodes linked to a person, by type (commitments, asks, situations, …). */
function liveNodeCounts(db: QueryContext['db'], personId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of readMindNodes(db, { person: personId }, 5000)) {
    if (n.phase === 'closed' || n.phase === 'done' || ENDED.has(n.status)) continue;
    out[n.type] = (out[n.type] ?? 0) + 1;
  }
  return out;
}

/**
 * Every known person, the most recent DM first (then the most recently heard
 * from, then by name). `promises` is the open promise list, which decides
 * whose a promise is by its label; without it, promises count by person id.
 */
export function listPeople(ctx: QueryContext, promises?: OpenPromiseItem[]): PersonSummary[] {
  const rows = ctx.db
    .prepare<[], PersonRow>('SELECT id, display_name, settings_json FROM persons')
    .all();
  const desc = (a: string | null, b: string | null): number =>
    a === b ? 0 : a === null ? 1 : b === null ? -1 : b.localeCompare(a);
  return rows
    .map((r) => summarize(ctx, r, promises))
    .sort(
      (a, b) =>
        desc(a.lastDmAt, b.lastDmAt) ||
        desc(a.lastHeardAt, b.lastHeardAt) ||
        a.name.localeCompare(b.name),
    );
}

/** One person with what Yuki keeps about them; undefined when unknown. */
export function readPersonDetail(
  ctx: QueryContext,
  id: string,
  promises?: OpenPromiseItem[],
): PersonDetail | undefined {
  const db = ctx.db;
  const row = db
    .prepare<[string], PersonRow>(
      'SELECT id, display_name, settings_json FROM persons WHERE id = ?',
    )
    .get(id);
  if (!row) return undefined;
  const memories = (kind: string, limit: number) =>
    queryMemories(db, { kind, persons: [id], status: 'open' }, 0, limit);
  const label = db.prepare<[string], { visibility_json: string }>(
    'SELECT visibility_json FROM memories WHERE id = ?',
  );
  const mindNodes = db
    .prepare<
      [string],
      {
        id: string;
        type: string;
        title: string;
        status: string;
        score: number | null;
        visibility_json: string;
      }
    >(
      'SELECT id, type, title, status, score, visibility_json FROM mind_nodes WHERE person_id = ? ORDER BY last_touched_at DESC',
    )
    .all(id)
    .map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      status: n.status,
      score: n.score,
      visibility: labelOf(n.visibility_json),
    }));
  return {
    person: summarize(ctx, row, promises),
    pages: memories('person_page', 5),
    threads: memories('thread', 200),
    promises: (promises ?? [])
      .filter((p) => p.person?.id === id)
      .map((p) => ({
        ...p,
        visibility: labelOf(label.get(p.id)?.visibility_json ?? ''),
      })),
    curiosities: memories('curiosity', 200),
    facts: memories('person_fact', FACTS),
    mindNodes,
    runs: queryTurns(ctx, { persons: [id], turnsOnly: true }, RECENT_RUNS).map((r) => r.summary),
  };
}
