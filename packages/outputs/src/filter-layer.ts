import type { BlocklistCategory } from '@yuki/persona';
import {
  createBlocklist,
  foldForMatch,
  type Blocklist,
  type BlocklistTerm,
} from './content-filter.js';

/** What happens when an output matches a rule. */
export const ON_HIT = ['rewrite', 'deflect', 'hold', 'log'] as const;
/** An action on a hit. */
export type OnHit = (typeof ON_HIT)[number];

/** A filter profile: which rules apply to one kind of output and what a hit does. */
export type FilterProfile = {
  /** Check the owner's avoid topics (one small model call per output). */
  topics: boolean;
  /** Platform rule categories checked with the topics (same call). */
  platform_rules: readonly string[];
  /**
   * `rewrite`: she writes it again once, told the category (a second hit
   * deflects); `deflect`: one of the owner's deflection lines goes out instead;
   * `hold`: nothing goes out and the owner is told; `log`: it goes out and the
   * hit is logged.
   */
  on_hit: OnHit;
};

/** The filter's settings (`content_filter`). */
export type FilterSettings = {
  avoid_topics: readonly { topic: string; keywords: readonly string[] }[];
  deflections: readonly string[];
  profiles: Readonly<Record<string, FilterProfile>>;
};

/** A rule an output matched: the layer and the category, never the text or the term. */
export type FilterHit = { layer: 'blocklist' | 'topic'; category: string };

/** What the topic and platform check answered; undefined when the call failed. */
export type TopicVerdict = { ok: true } | { ok: false; category: string } | undefined;

/** The model check of layer 2, given by the daemon (a utility call). */
export type TopicCheck = (input: {
  text: string;
  topics: readonly string[];
  rules: readonly string[];
  profile: string;
}) => Promise<TopicVerdict>;

/** A filter result. */
export type FilterResult =
  | { ok: true; unchecked: boolean }
  | { ok: false; hits: FilterHit[]; action: OnHit; unchecked: boolean };

/**
 * The output content filter: one layer every outgoing text passes (chat
 * replies, her own messages, video scripts; later voice and stream), driven
 * by data the owner keeps: the blocklist (`persona/blocklist.yaml`, always on,
 * no model call), the avoid topics and platform rules, a profile per kind of
 * output, and the deflection lines.
 */
export interface ContentFilter {
  /** Check a text for an output profile (`discord_dm`, `discord_channel`, `video`, …). */
  check(text: string, profile: string): Promise<FilterResult>;
  /** One of the owner's deflection lines. */
  deflection(random?: () => number): string;
  /** The profile used for an output (an unknown one: blocklist only, rewrite). */
  profile(name: string): FilterProfile;
}

/** Turn blocklist categories into terms (a trailing `*` matches word starts). */
export function blocklistFromCategories(categories: readonly BlocklistCategory[]): Blocklist {
  const terms: BlocklistTerm[] = [];
  for (const c of categories)
    for (const raw of c.terms) {
      const prefix = raw.endsWith('*');
      const term = foldForMatch(prefix ? raw.slice(0, -1) : raw).trim();
      if (term !== '') terms.push({ term, prefix, category: c.category });
    }
  return createBlocklist(terms);
}

const FALLBACK: FilterProfile = { topics: false, platform_rules: [], on_hit: 'rewrite' };

/** Create the {@link ContentFilter}; `blocklist` and `settings` are read on every check, so edits apply at once. */
export function createContentFilter(deps: {
  blocklist: () => Blocklist;
  settings: () => FilterSettings;
  topicCheck: TopicCheck;
}): ContentFilter {
  const profile = (name: string): FilterProfile => deps.settings().profiles[name] ?? FALLBACK;
  return {
    profile,
    deflection(random = Math.random) {
      const lines = deps.settings().deflections;
      return lines[Math.floor(random() * lines.length)] ?? lines[0] ?? '';
    },
    async check(text, name) {
      const p = profile(name);
      const hits: FilterHit[] = [];
      const b = deps.blocklist().match(text);
      if (b) hits.push({ layer: 'blocklist', category: b.category });
      const settings = deps.settings();
      const topics = p.topics ? settings.avoid_topics.map((t) => t.topic) : [];
      let unchecked = false;
      if (topics.length > 0 || p.platform_rules.length > 0) {
        const v = await deps.topicCheck({ text, topics, rules: p.platform_rules, profile: name });
        if (v === undefined) unchecked = true;
        else if (!v.ok) hits.push({ layer: 'topic', category: v.category.slice(0, 80) });
      }
      return hits.length === 0
        ? { ok: true, unchecked }
        : { ok: false, hits, action: p.on_hit, unchecked };
    },
  };
}
