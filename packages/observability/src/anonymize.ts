import type { Db } from '@yuki/memory';

/** A Discord id (snowflake): 15–21 digits not inside a longer number. */
const SNOWFLAKE = /(?<!\d)\d{15,21}(?!\d)/g;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** How a string appears inside JSON text (without the quotes). */
const inJson = (s: string): string => JSON.stringify(s).slice(1, -1);

/**
 * Replace every person id, person name and Discord id in a JSON document's text with
 * stable placeholders: the people the database knows become `anon:p1`, `anon:p2`, … (by
 * the order of their ids, so two bundles of the same data match; a Discord id of theirs in a
 * lane becomes `p1`) and their names `Person-1`, …; their first names too. Every other Discord
 * id becomes `id1`, `id2`, ….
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
  // The snowflakes that are a person: from their PersonId and their platform ids.
  const personOfSnowflake = new Map<string, number>();
  const snowflakesOf = (id: string): string[] => id.match(SNOWFLAKE) ?? [];
  for (const p of persons)
    for (const sf of snowflakesOf(p.id)) personOfSnowflake.set(sf, index.get(p.id) ?? 0);
  for (const pi of platformIds) {
    const n = index.get(pi.person_id);
    if (n !== undefined)
      for (const sf of snowflakesOf(pi.platform_id)) personOfSnowflake.set(sf, n);
  }

  let out = text;
  // 1. Whole person ids, longest first (an id may contain another).
  for (const p of [...persons].sort((a, b) => b.id.length - a.id.length)) {
    const n = index.get(p.id) ?? 0;
    out = out.replace(new RegExp(escapeRe(inJson(p.id)), 'g'), `anon:p${String(n)}`);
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
  // 3. Names and first names (3+ letters), whole words, longest first.
  const names: { name: string; n: number }[] = [];
  for (const p of persons) {
    const n = index.get(p.id) ?? 0;
    const full = p.display_name.trim();
    if (full.length >= 2) names.push({ name: full, n });
    for (const part of full.split(/\s+/u))
      if (part.length >= 3 && part !== full) names.push({ name: part, n });
  }
  names.sort((a, b) => b.name.length - a.name.length);
  for (const { name, n } of names) {
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escapeRe(inJson(name))}(?![\\p{L}\\p{N}_])`,
      'giu',
    );
    out = out.replace(re, `Person-${String(n)}`);
  }
  return out;
}
