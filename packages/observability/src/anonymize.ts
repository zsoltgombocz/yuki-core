import type { Db } from '@yuki/memory';

/** A Discord id (snowflake): 15–21 digits not inside a longer number. */
const SNOWFLAKE = /(?<!\d)\d{15,21}(?!\d)/g;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** How a string appears inside JSON text (without the quotes). */
const inJson = (s: string): string => JSON.stringify(s).slice(1, -1);

/** The last part of a platform id (`twitch:coolgamer` → `coolgamer`), when it can name someone. */
function handleOf(id: string): string | undefined {
  const last = id.split(':').pop() ?? '';
  // Very short handles would hit ordinary words (and short numbers ordinary numbers).
  const min = /^\d+$/.test(last) ? 6 : 4;
  return last.length >= min && last !== id ? last : undefined;
}

/**
 * Replace every person id, person name and platform id in a JSON document's text with
 * stable placeholders: the people the database knows become `anon:p1`, `anon:p2`, … (by
 * the order of their ids, so two bundles of the same data match); every platform id of
 * theirs (Discord, Twitch, web, …) becomes `anon:pN` too, and its last part (a Discord id,
 * a login, a session id inside a lane) `pN`; their names and name parts become `Person-1`, …,
 * also as the start of a longer word (an inflected form, in any script: `Zsoltnak` →
 * `Person-1nak`). Every other Discord id becomes `id1`, `id2`, ….
 * Works on the text so keys, lanes and free text are all covered.
 */
export function anonymizeJsonText(db: Db, text: string): string {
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

  let out = text;
  // 1. Whole ids, longest first (an id may contain another).
  for (const [id, n] of [...wholeIds].sort((a, b) => b[0].length - a[0].length)) {
    out = out.replace(new RegExp(escapeRe(inJson(id)), 'g'), `anon:p${String(n)}`);
  }
  // 2. Discord ids: a person's become theirs, any other a numbered placeholder.
  const others = new Map<string, number>();
  out = out.replace(SNOWFLAKE, (sf) => {
    const n = personOfSnowflake.get(sf);
    if (n !== undefined) return `p${String(n)}`;
    let k = others.get(sf);
    if (k === undefined) others.set(sf, (k = others.size + 1));
    return `id${String(k)}`;
  });
  // 3. Other handles (a login, a web session id) wherever they stand as a word.
  for (const [h, n] of [...handles].sort((a, b) => b[0].length - a[0].length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(inJson(h))}(?![\\p{L}\\p{N}_])`, 'giu');
    out = out.replace(re, `p${String(n)}`);
  }
  // 4. Names and name parts (3+ letters), longest first, at the start of a word: an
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
  for (const { name, n } of names) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(inJson(name))}`, 'giu');
    // A placeholder already written stays as it is (a short name may start it).
    out = out.replace(re, (m: string, at: number, all: string) =>
      all.startsWith('Person-', at) ? m : `Person-${String(n)}`,
    );
  }
  return out;
}
