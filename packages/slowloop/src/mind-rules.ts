import type { MindNode } from '@yuki/memory';
import { z } from 'zod';

/** Settings of the curiosity rules (`mind.*`). */
export type CuriosityConfig = {
  itch: { decay_per_day: number };
  curiosities: { max_open: number };
  research: { itch_threshold: number; extra_per_day: number; discovery_share: number };
  boredom: { drop_after: number; max_topic_share: number };
};

/** A curiosity's payload in `mind_nodes.data_json`. */
export const curiosityDataSchema = z.object({
  question: z.string().optional(),
  answer: z.string().optional(),
  /** The root of the topic it belongs to (itself, or what it was spawned from). */
  topic: z.string().optional(),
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
});
/** One research run in the fairness log. */
export type ResearchLogEntry = z.infer<typeof researchLogEntrySchema>;

const WINDOW_MS = 48 * 3_600_000;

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
