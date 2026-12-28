import type { Db } from '@yuki/memory';

/**
 * A Discord id (snowflake): 15–21 digits not inside a longer number and not the fraction
 * of a decimal written in text (`0.7178670000000001`).
 */
const SNOWFLAKE = /(?<!\d|\d\.)\d{15,21}(?!\d)/g;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The last part of a platform id (`twitch:coolgamer` → `coolgamer`), when it can name someone. */
function handleOf(id: string): string | undefined {
  const last = id.split(':').pop() ?? '';
  // Very short handles would hit ordinary words (and short numbers ordinary numbers).
  const min = /^\d+$/.test(last) ? 6 : 4;
  return last.length >= min && last !== id ? last : undefined;
}

/** Rewrites one string: `text` for a value (every rule), `key` for an object key (ids only). */
type Rewriter = { text: (s: string) => string; key: (s: string) => string };

function createRewriter(db: Db): Rewriter {
  const persons = db
    .prepare<[], { id: string; display_name: string }>(
      'SELECT id, display_name FROM persons ORDER BY id',
    )
    .all();
  const platformIds = db
    .prepare<[], { platform_id: string; person_id: string }>(
      'SELECT platform_id, person_id FROM person_ids ORDER BY platform_id',
    )
    .all();
  const index = new Map(persons.map((p, i) => [p.id, i + 1]));
  // Every id that is a person: their PersonId and all their platform ids.
  const wholeIds = new Map<string, number>();
  for (const p of persons) wholeIds.set(p.id, index.get(p.id) ?? 0);
  for (const pi of platformIds) {
    const n = index.get(pi.person_id);
    if (n !== undefined && !wholeIds.has(pi.platform_id)) wholeIds.set(pi.platform_id, n);
  }
  // The snowflakes and handles that are a person (inside lanes and free text).
  const personOfSnowflake = new Map<string, number>();
  const handles = new Map<string, number>();
  const snowflakesOf = (id: string): string[] => id.match(SNOWFLAKE) ?? [];
  for (const [id, n] of wholeIds) {
    for (const sf of snowflakesOf(id)) personOfSnowflake.set(sf, n);
    const h = handleOf(id);
    if (h !== undefined && !handles.has(h)) handles.set(h, n);
  }
  // Whole ids, longest first (an id may contain another).
  const idRules = [...wholeIds]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([id, n]) => ({ re: new RegExp(escapeRe(id), 'g'), to: `anon:p${String(n)}` }));
  const handleRules = [...handles]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([h, n]) => ({
      // Not the fraction of a decimal either (a numeric handle in `0.98765432`).
      re: new RegExp(`(?<![\\p{L}\\p{N}_]|\\d\\.)${escapeRe(h)}(?![\\p{L}\\p{N}_])`, 'giu'),
      to: `p${String(n)}`,
    }));
  // Names and name parts (3+ letters), longest first, at the start of a word: an
  // inflected or compound form keeps its ending but loses the name.
  const names: { name: string; n: number }[] = [];
  for (const p of persons) {
    const n = index.get(p.id) ?? 0;
    const full = p.display_name.trim();
    if (full.length >= 2) names.push({ name: full, n });
    for (const part of full.split(/\s+/u))
      if (Array.from(part).length >= 3 && part !== full) names.push({ name: part, n });
  }
  names.sort((a, b) => b.name.length - a.name.length);
  const nameRules = names.map(({ name, n }) => ({
    re: new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(name)}`, 'giu'),
    to: `Person-${String(n)}`,
  }));

  const others = new Map<string, number>();
  const ids = (s: string): string => {
    let out = s;
    // 1. Whole ids.
    for (const { re, to } of idRules) out = out.replace(re, to);
    // 2. Discord ids: a person's become theirs, any other a numbered placeholder.
    return out.replace(SNOWFLAKE, (sf) => {
      const n = personOfSnowflake.get(sf);
      if (n !== undefined) return `p${String(n)}`;
      let k = others.get(sf);
      if (k === undefined) others.set(sf, (k = others.size + 1));
      return `id${String(k)}`;
    });
  };
  const text = (s: string): string => {
    let out = ids(s);
    // 3. Other handles (a login, a web session id) wherever they stand as a word.
    for (const { re, to } of handleRules) out = out.replace(re, to);
    // 4. Names; a placeholder already written stays as it is (a short name may start it).
    for (const { re, to } of nameRules)
      out = out.replace(re, (m: string, at: number, all: string) =>
        all.startsWith('Person-', at) ? m : to,
      );
    return out;
  };
  return { text, key: ids };
}

function walk(value: unknown, rw: Rewriter): unknown {
  if (typeof value === 'string') return rw.text(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, rw));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[rw.key(k)] = walk(v, rw);
    return out;
  }
  // Numbers, booleans and null carry no identity: a long number is a value, not an id.
  return value;
}

/**
 * Replace every person id, person name and platform id in a JSON value with stable
 * placeholders: the people the database knows become `anon:p1`, `anon:p2`, … (by the order
 * of their ids, so two bundles of the same data match); every platform id of theirs
 * (Discord, Twitch, web, …) becomes `anon:pN` too, and its last part (a Discord id, a login,
 * a session id inside a lane) `pN`; their names and name parts become `Person-1`, …, also as
 * the start of a longer word (an inflected form, in any script: `Zsoltnak` → `Person-1nak`).
 * Every other Discord id becomes `id1`, `id2`, ….
 *
 * Only strings are rewritten: string values get every rule, object keys only the id rules
 * (so a key that is a person or Discord id is replaced, while ordinary keys stay intact).
 * Numbers, booleans, null and the shape of the document are never touched.
 */
export function anonymizeJson(db: Db, value: unknown): unknown {
  return walk(value, createRewriter(db));
}

/**
 * {@link anonymizeJson} on a JSON document's text: parses it, rewrites its strings and
 * serializes it again, so the result is always valid JSON of the same shape.
 */
export function anonymizeJsonText(db: Db, text: string): string {
  return JSON.stringify(anonymizeJson(db, JSON.parse(text) as unknown));
}
