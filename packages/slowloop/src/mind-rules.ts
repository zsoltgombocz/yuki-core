import type { MindNode } from '@yuki/memory';
import { z } from 'zod';

/** Settings of the curiosity rules (`mind.*`). */
export type CuriosityConfig = {
  itch: { decay_per_day: number };
  curiosities: { max_open: number; self_share: number };
  research: {
    itch_threshold: number;
    web_slots_per_day: number;
    web_slots_per_hour?: number;
    discovery_share: number;
  };
  boredom: { drop_after: number; max_topic_share: number };
};

/** A curiosity's payload in `mind_nodes.data_json`. */
export const curiosityDataSchema = z.object({
  question: z.string().optional(),
  answer: z.string().optional(),
  /** The root of the topic it belongs to (itself, or what it was spawned from). */
  topic: z.string().optional(),
  /** `self`: about herself (her own curiosity, persona, inner states); `world` otherwise. */
  about: z.enum(['self', 'world']).optional(),
  noProgress: z.number().int().nonnegative().default(0),
  researchRuns: z.number().int().nonnegative().default(0),
});
/** A curiosity's payload. */
export type CuriosityData = z.infer<typeof curiosityDataSchema>;

/** A curiosity's payload, defaults filled in (anything broken reads as fresh). */
export function curiosityData(node: Pick<MindNode, 'data'>): CuriosityData {
  const r = curiosityDataSchema.safeParse(node.data);
  return r.success ? r.data : { noProgress: 0, researchRuns: 0 };
}

/** The topic a curiosity belongs to: its root, for the fairness cap. */
export function topicOf(node: Pick<MindNode, 'id' | 'data'>): string {
  return curiosityData(node).topic ?? node.id;
}

/** Starting itch by where a curiosity came from. */
export function startItch(origin: string): number {
  return origin === 'spark' ? 0.6 : origin === 'own_thought' ? 0.4 : 0.5;
}

const DAY_MS = 86_400_000;

/**
 * Itch after `elapsedMs` of slow decay; a curiosity worked on without
 * progress decays faster (boredom): `itch × decay^(days × (1 + noProgress))`.
 */
export function decayedItch(
  itch: number,
  elapsedMs: number,
  noProgress: number,
  decayPerDay: number,
): number {
  if (elapsedMs <= 0) return itch;
  const days = elapsedMs / DAY_MS;
  return Math.max(0, itch * decayPerDay ** (days * (1 + noProgress)));
}

/** One research run in the fairness log. */
export const researchLogEntrySchema = z.object({
  at: z.string(),
  node: z.string(),
  topic: z.string(),
  about: z.enum(['self', 'world']).optional(),
});
/** One research run in the fairness log. */
export type ResearchLogEntry = z.infer<typeof researchLogEntrySchema>;

const WINDOW_MS = 48 * 3_600_000;

/** How many curiosities a free web slot offers the next tick. */
export const OFFER_SIZE = 3;

/** Whether a curiosity is about herself: by its stored mark, else by its words. */
export function aboutOf(node: Pick<MindNode, 'data' | 'body' | 'title'>): 'self' | 'world' {
  return curiosityData(node).about ?? (isAboutSelf(node.body || node.title) ? 'self' : 'world');
}

/**
 * The curiosities a free web slot offers (itchiest first, at most
 * {@link OFFER_SIZE}): open, at or above the threshold, no topic above
 * `max_topic_share` of the research of 48 hours, and at most one about herself,
 * none when a third of that research already was. The planned one comes first
 * while it is open and fits the same rules.
 */
export function offerResearch(
  curiosities: readonly MindNode[],
  log: readonly ResearchLogEntry[],
  nowMs: number,
  config: Pick<CuriosityConfig, 'research' | 'boredom'>,
  planned: string | null = null,
): MindNode[] {
  const recent = log.filter((e) => {
    const age = nowMs - Date.parse(e.at);
    return age >= 0 && age < WINDOW_MS;
  });
  const byTopic = new Map<string, number>();
  for (const e of recent) byTopic.set(e.topic, (byTopic.get(e.topic) ?? 0) + 1);
  const total = recent.length + 1;
  const selfRecent = recent.filter((e) => e.about === 'self').length;
  const selfAllowed = recent.length < 3 || selfRecent / recent.length < 1 / 3;
  const eligible = [...curiosities]
    .filter((n) => n.type === 'curiosity' && n.status === 'open')
    .filter((n) => (n.score ?? 0) >= config.research.itch_threshold || n.id === planned)
    .filter((n) => {
      const used = (byTopic.get(topicOf(n)) ?? 0) + 1;
      // With few runs in the window the share is meaningless: two in a row are fine.
      return total < 3 || used / total <= config.boredom.max_topic_share;
    })
    .sort(
      (a, b) =>
        (b.id === planned ? 1 : 0) - (a.id === planned ? 1 : 0) || (b.score ?? 0) - (a.score ?? 0),
    );
  const out: MindNode[] = [];
  let self = 0;
  for (const n of eligible) {
    if (out.length >= OFFER_SIZE) break;
    if (aboutOf(n) === 'self') {
      if (!selfAllowed || self >= 1) continue;
      self++;
    }
    out.push(n);
  }
  return out;
}

const FIRST_PERSON = /\b(i|i'm|i've|i'd|i'll|me|my|mine|myself)\b/i;

/** Whether a question is about herself (it speaks of I, me or my). */
export function isAboutSelf(text: string): boolean {
  return FIRST_PERSON.test(text);
}

const HANDLING =
  /\b(curiosit\w*|questions?|questioning|naming|circl\w*|itch\w*|ritual|narrat\w*|research\w*|reading|read)\b/i;
const REPEAT = /\b(keep|kept|never|still|again|pattern|habit|instead|in a row|times|promis\w*)\b/i;

/**
 * Whether a thought is about how she handles her own curiosities (keeps
 * naming, circling or not reading them): a curiosity is never spawned from
 * such a thought, so the mind does not loop on itself.
 */
export function isMetaThought(text: string): boolean {
  return FIRST_PERSON.test(text) && HANDLING.test(text) && REPEAT.test(text);
}

const STOP = new Set(
  'that this with have from what about they their there than then when which would could should just into been were your like only even still more some keep keeps kept itself being does doing because thing things really also over very will maybe actually today time now'.split(
    ' ',
  ),
);

/** The content words of a text (lower case, four letters or more, simple endings off). */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().match(/[a-z][a-z']+/g) ?? []) {
    if (w.length < 4 || STOP.has(w)) continue;
    const suffix = ['ing', 'ed', 'es', 's'].find((x) => w.endsWith(x) && w.length - x.length >= 4);
    out.add(suffix !== undefined ? w.slice(0, -suffix.length) : w);
  }
  return out;
}

/** Shared content words over the smaller set (0 when either is empty). */
export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared / Math.min(a.size, b.size);
}

/** Recent thoughts compared for repetition. */
export const REPEAT_WINDOW = 6;

/**
 * Whether a thought repeats her recent ones: it shares at least half its
 * content words with one of them, or at least 40% with two (circling one
 * point). Returns the thought it repeats most, else undefined.
 */
export function repeatedThought(text: string, recent: readonly string[]): string | undefined {
  const mine = contentWords(text);
  const scored = recent
    .slice(0, REPEAT_WINDOW)
    .map((t) => ({ t, o: overlap(mine, contentWords(t)) }))
    .sort((a, b) => b.o - a.o);
  const [first, second] = scored;
  if (first === undefined) return undefined;
  if (first.o >= 0.5 || (second !== undefined && second.o >= 0.4)) return first.t;
  return undefined;
}

/**
 * The node most related to a text by shared content words (at least two, or a
 * third of the smaller side), or undefined.
 */
export function mostRelated<T extends { id: string; title: string; body: string }>(
  text: string,
  nodes: readonly T[],
): T | undefined {
  const mine = contentWords(text);
  let best: { n: T; o: number; shared: number } | undefined;
  for (const n of nodes) {
    const theirs = contentWords(`${n.title} ${n.body}`);
    const o = overlap(mine, theirs);
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared++;
    if (shared === 0) continue;
    if (best === undefined || o > best.o) best = { n, o, shared };
  }
  return best !== undefined && (best.shared >= 2 || best.o >= 1 / 3) ? best.n : undefined;
}

/** Which way a thought turned, by its words, when the tick did not say. */
export function facingOf(text: string): 'inward' | 'outward' {
  return isMetaThought(text) ||
    /\b(myself|my own|persona|personality|curiosit\w*|who i am|what i am|i feel|i notice)\b/i.test(
      text,
    )
    ? 'inward'
    : 'outward';
}

/** Share of inward thoughts above which the next tick is asked to look outward. */
export const INWARD_NUDGE_SHARE = 0.4;

/**
 * The curiosity to research now, if any: open, itch at or above the
 * threshold, and its topic below `max_topic_share` of the research runs of
 * the last 48 hours (counting this one), so no single topic takes over. The
 * itchiest wins.
 */
export function pickResearch(
  curiosities: readonly MindNode[],
  log: readonly ResearchLogEntry[],
  nowMs: number,
  config: Pick<CuriosityConfig, 'research' | 'boredom'>,
): MindNode | undefined {
  const recent = log.filter((e) => {
    const age = nowMs - Date.parse(e.at);
    return age >= 0 && age < WINDOW_MS;
  });
  const byTopic = new Map<string, number>();
  for (const e of recent) byTopic.set(e.topic, (byTopic.get(e.topic) ?? 0) + 1);
  const total = recent.length + 1;
  return [...curiosities]
    .filter((n) => n.type === 'curiosity' && n.status === 'open')
    .filter((n) => (n.score ?? 0) >= config.research.itch_threshold)
    .filter((n) => {
      const used = (byTopic.get(topicOf(n)) ?? 0) + 1;
      // With few runs in the window the share is meaningless: two in a row are fine.
      return total < 3 || used / total <= config.boredom.max_topic_share;
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0];
}

/**
 * Whether the heartbeat's mind work should be a discovery roam (reading
 * something new) rather than research: when nothing is ready, or when fewer
 * than `discovery_share` of the recent mind work was discovery, so the mind
 * never narrows to what it already knows.
 */
export function wantsDiscovery(
  recentKinds: readonly ('research' | 'discovery')[],
  readyExists: boolean,
  discoveryShare: number,
): boolean {
  if (!readyExists) return true;
  const window = Math.max(1, Math.round(1 / Math.max(discoveryShare, 0.01)));
  const last = recentKinds.slice(-(window - 1));
  // Only once the window is full: the first mind work of a fresh install may be research.
  return last.length >= window - 1 && !last.includes('discovery');
}

/**
 * A note's path as kept in the mind: relative to her notes folder. The notes
 * tool answers "Saved notes/…", so a run may report either form; both name
 * the same file.
 */
export function notePath(path: string): string {
  return path
    .trim()
    .replace(/^\/+/, '')
    .replace(/^(notes\/)+/, '');
}
