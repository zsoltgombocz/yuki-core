import { readFileSync } from 'node:fs';

/** One blocklist term: whole word, or a word start when it ends with `*`. */
export type BlocklistTerm = { term: string; prefix: boolean; category: string };

/** A blocklist hit: the category only, never the term or the text. */
export type BlocklistHit = { category: string };

/** Layer 1 of the content filter: a deterministic blocklist. */
export interface Blocklist {
  /** The first hit in a text, or undefined. */
  match(text: string): BlocklistHit | undefined;
  /** How many terms it holds. */
  size(): number;
}

const SUBSTITUTIONS: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '@': 'a',
  $: 's',
};

/**
 * Fold a text for matching: NFKC, lower case, diacritics removed and common
 * character substitutions (`0→o`, `1→i`, `3→e`, `4→a`, `5→s`, `@→a`, `$→s`)
 * folded, so `n4sty` and `násty` both read `nasty`. Repeated letters are
 * handled per word by {@link collapse}.
 */
export function foldForMatch(text: string): string {
  const base = text
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
  let out = '';
  for (const ch of base) out += SUBSTITUTIONS[ch] ?? ch;
  return out;
}

/** A word with repeated letters collapsed (`naaasty` → `nasty`). */
export function collapse(word: string): string {
  return word.replace(/(\p{L})\1+/gu, '$1');
}

/** The words of a folded text. */
function words(folded: string): string[] {
  return folded.split(/[^\p{L}\p{N}]+/u).filter((w) => w !== '');
}

/**
 * Parse a blocklist file: one term per line, `#` comments, `[category]`
 * headers; a trailing `*` matches any word ending. Terms are folded like the
 * text they are matched against.
 */
export function parseBlocklist(text: string): BlocklistTerm[] {
  const out: BlocklistTerm[] = [];
  let category = 'blocked';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const header = /^\[([^\]]{1,40})\]$/.exec(line);
    if (header) {
      category = (header[1] ?? 'blocked').trim().toLowerCase();
      continue;
    }
    const prefix = line.endsWith('*');
    const term = foldForMatch(prefix ? line.slice(0, -1) : line).trim();
    if (term === '') continue;
    out.push({ term, prefix, category });
  }
  return out;
}

/** Create a {@link Blocklist} from parsed terms. A multi-word term matches those words in a row. */
export function createBlocklist(terms: readonly BlocklistTerm[]): Blocklist {
  // A word matches a term when both read the same with repeats collapsed and the
  // word is not shorter: `naaasty` matches `nasty`, but `as` does not match `ass`.
  const parsed = terms
    .map((t) => ({ ...t, parts: words(t.term).map((w) => ({ c: collapse(w), len: w.length })) }))
    .filter((t) => t.parts.length > 0);
  return {
    size: () => parsed.length,
    match(text) {
      const ws = words(foldForMatch(text)).map((w) => ({ c: collapse(w), len: w.length }));
      for (let i = 0; i < ws.length; i++) {
        for (const t of parsed) {
          const n = t.parts.length;
          if (i + n > ws.length) continue;
          let hit = true;
          for (let k = 0; k < n; k++) {
            const w = ws[i + k];
            const p = t.parts[k];
            if (!w || !p) {
              hit = false;
              break;
            }
            const last = k === n - 1;
            const same = w.c === p.c && w.len >= p.len;
            if (!(same || (last && t.prefix && w.c.startsWith(p.c) && w.len >= p.len))) {
              hit = false;
              break;
            }
          }
          if (hit) return { category: t.category };
        }
      }
      return undefined;
    },
  };
}

/**
 * Read the blocklist file. A missing file is an empty list (layer 1 then
 * blocks nothing, and `missing` says so for the doctor and the logs).
 */
export function loadBlocklist(path: string): { blocklist: Blocklist; missing: boolean } {
  try {
    return {
      blocklist: createBlocklist(parseBlocklist(readFileSync(path, 'utf8'))),
      missing: false,
    };
  } catch {
    return { blocklist: createBlocklist([]), missing: true };
  }
}
