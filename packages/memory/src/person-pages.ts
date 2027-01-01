import { zonedToUtc } from '@yuki/kernel';
import type { Audience } from './visibility.js';
import type { MemoryRecord, MemoryRepository } from './memories.js';
import { normalize } from './statements.js';

/**
 * A person page: a short living page about one person in Yuki's own words,
 * one per person and compartment. The free parts (who they are to her, shared
 * topics, how they like to talk) may be rewritten any time; the three lists
 * (running jokes, ongoing stories, what she wants to ask) only grow, and an
 * item leaves them only as resolved or faded, with a reason.
 */
export type PersonPage = {
  who: string;
  topics: string[];
  jokes: string[];
  stories: string[];
  curious: string[];
  style: string;
};

/** The lists that never lose an item by a rewrite. */
export const PROTECTED_LISTS = ['jokes', 'stories', 'curious'] as const;
/** A protected list. */
export type ProtectedList = (typeof PROTECTED_LISTS)[number];

/** Items per list at most (the page stays short). */
export const PAGE_LIST_MAX = 10;
/** Characters of a whole page at most (about 300 words). */
export const PAGE_MAX_CHARS = 2400;

const HEADINGS: Record<keyof PersonPage, string> = {
  who: 'Who they are to me',
  topics: 'Shared topics',
  jokes: 'Running jokes',
  stories: 'Ongoing stories',
  curious: 'Things I want to ask',
  style: 'How they like to talk',
};

/** An empty page. */
export function emptyPage(): PersonPage {
  return { who: '', topics: [], jokes: [], stories: [], curious: [], style: '' };
}

/** The page as the text stored in the memory (and shown in the context). */
export function renderPage(p: PersonPage): string {
  const list = (items: string[]): string => items.map((i) => `- ${i}`).join('\n');
  const parts: string[] = [];
  if (p.who.trim() !== '') parts.push(`${HEADINGS.who}: ${p.who.trim()}`);
  if (p.topics.length > 0) parts.push(`${HEADINGS.topics}: ${p.topics.join('; ')}`);
  for (const k of PROTECTED_LISTS)
    if (p[k].length > 0) parts.push(`${HEADINGS[k]}:\n${list(p[k])}`);
  if (p.style.trim() !== '') parts.push(`${HEADINGS.style}: ${p.style.trim()}`);
  return parts.join('\n');
}

/** Read a stored page back (what {@link renderPage} wrote); unknown lines are kept in `who`. */
export function parsePage(text: string): PersonPage {
  const page = emptyPage();
  let list: ProtectedList | undefined;
  const extra: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (list !== undefined && line.startsWith('- ')) {
      page[list].push(line.slice(2).trim());
      continue;
    }
    list = undefined;
    const heading = (Object.keys(HEADINGS) as (keyof PersonPage)[]).find((k) =>
      line.startsWith(`${HEADINGS[k]}:`),
    );
    if (heading === undefined) {
      extra.push(line);
      continue;
    }
    const rest = line.slice(HEADINGS[heading].length + 1).trim();
    if (heading === 'who' || heading === 'style') page[heading] = rest;
    else if (heading === 'topics')
      page.topics = rest
        .split(';')
        .map((t) => t.trim())
        .filter((t) => t !== '');
    else list = heading;
  }
  if (extra.length > 0) page.who = [page.who, ...extra].filter((x) => x !== '').join(' ');
  return page;
}

/** Word sets for a loose match (a rephrased item is the same item). */
function words(s: string): Set<string> {
  return new Set(
    normalize(s)
      .split(' ')
      .filter((w) => w.length >= 3),
  );
}

/** Whether two items say the same thing: equal, or most of the shorter one's words in the other. */
export function sameItem(a: string, b: string): boolean {
  const x = normalize(a);
  const y = normalize(b);
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return false;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size) >= 0.6;
}

/** An item taken off a protected list, and why. */
export type RemovedItem = { item: string; reason: 'resolved' | 'faded'; note?: string | undefined };

/** What a page update would lose without saying why. */
export type PageCheck = { missing: { list: ProtectedList; item: string }[] };

/**
 * Check an update against the page it replaces: every item of a protected
 * list must still be there (as the same item, maybe rephrased) or be listed
 * as removed, resolved or faded.
 */
export function checkPageUpdate(
  before: PersonPage | undefined,
  after: PersonPage,
  removed: readonly RemovedItem[],
): PageCheck {
  const missing: PageCheck['missing'] = [];
  if (!before) return { missing };
  for (const list of PROTECTED_LISTS)
    for (const item of before[list]) {
      const kept = after[list].some((x) => sameItem(item, x));
      const gone = removed.some((r) => sameItem(item, r.item));
      if (!kept && !gone) missing.push({ list, item });
    }
  return { missing };
}

/**
 * The refusal of a page update that would lose items, written to teach the fix: how many
 * items of which list are missing, what to do with them, and the items themselves (clipped).
 */
export function pageLossText(missing: PageCheck['missing']): string {
  const counts = new Map<string, number>();
  for (const m of missing) counts.set(m.list, (counts.get(m.list) ?? 0) + 1);
  const summary = [...counts].map(([list, n]) => `${list} ${String(n)}`).join(', ');
  const clip = (t: string): string => (t.length > 60 ? `${t.slice(0, 60)}…` : t);
  return [
    `${String(missing.length)} item(s) of your page would be lost (${summary}).`,
    'Send the whole page back with each of them kept in its list (the same text is fine),',
    'or list it in removed with reason resolved or faded.',
    `If the page would get too long or a list is full (at most ${String(PAGE_LIST_MAX)} items each), put the oldest in removed as faded.`,
    `Missing: ${missing.map((m) => `${m.list}: "${clip(m.item)}"`).join('; ')}`,
  ].join(' ');
}

/** The revision reason of an update: what left the page and why (no other content). */
export function removalReason(removed: readonly RemovedItem[]): string {
  if (removed.length === 0) return 'person page updated';
  return `person page updated; removed: ${removed
    .map((r) => `"${r.item.slice(0, 80)}" (${r.reason}${r.note ? `: ${r.note.slice(0, 80)}` : ''})`)
    .join('; ')}`.slice(0, 1000);
}

/** Whether two labels are the same compartment. */
function sameLabel(a: MemoryRecord['visibility'], b: Audience): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The open page of a person in exactly this compartment (a public page in
 * the public one, their private page in theirs), if any.
 */
export function pageIn(
  memories: Pick<MemoryRepository, 'list'>,
  personId: string,
  compartment: Audience,
): MemoryRecord | undefined {
  return memories
    .list(compartment, {
      kinds: ['person_page'],
      personId,
      statuses: ['open'],
      order: 'desc',
      limit: 5,
    })
    .find((m) => sameLabel(m.visibility, compartment));
}

/**
 * The page a turn with this person shows: in a private context their private
 * page when there is one, else the public page; in a public context only the
 * public page (a private page is never visible there).
 */
export function pageFor(
  memories: Pick<MemoryRepository, 'list'>,
  personId: string,
  audience: Audience,
): MemoryRecord | undefined {
  const pages = memories.list(audience, {
    kinds: ['person_page'],
    personId,
    statuses: ['open'],
    order: 'desc',
    limit: 5,
  });
  return pages.find((m) => m.visibility.kind === 'private') ?? pages[0];
}

/**
 * An activity's end given as local wall time `YYYY-MM-DD HH:MM` (or an ISO
 * instant) in `tz`, as an ISO instant; undefined when it cannot be read.
 */
export function activityEnd(value: string, tz: string): string | undefined {
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value.trim());
  if (local) {
    const [, y, mo, d, h, mi] = local.map(Number);
    if (
      y === undefined ||
      mo === undefined ||
      d === undefined ||
      h === undefined ||
      mi === undefined
    )
      return undefined;
    return zonedToUtc({ year: y, month: mo, day: d, hour: h, minute: mi }, tz).toISOString();
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && /[zZ]|[+-]\d{2}:?\d{2}$/.test(value.trim())
    ? new Date(ms).toISOString()
    : undefined;
}

/**
 * When the activities a person is doing right now end (the latest end of
 * their open activity threads still running at `nowMs`), or undefined.
 */
export function activityUntil(
  memories: Pick<MemoryRepository, 'list'>,
  personId: string,
  audience: Audience,
  nowMs: number,
): number | undefined {
  let until: number | undefined;
  for (const m of memories.list(audience, {
    kinds: ['thread'],
    personId,
    statuses: ['open'],
    order: 'desc',
    limit: 50,
  })) {
    if (m.endsAt === null) continue;
    const end = Date.parse(m.endsAt);
    if (end > nowMs && (until === undefined || end > until)) until = end;
  }
  return until;
}
