import type { Visibility } from '@yuki/events';
import { canSee, joinTaint, PUBLIC, type Audience } from '@yuki/memory';
import { defaultEstimator, type TokenEstimator } from './tokens.js';
import { digestTime, isPast, localClock, spanText } from './time-digest.js';
import { escapeData } from './wrap.js';
import type {
  MindEdgeView,
  MindEventItem,
  MindNodeView,
  PersonNowView,
  SelfNowView,
} from './mind-port.js';

/** The four sections of the State block. */
export type StateSection = 'with_you' | 'since' | 'me' | 'abilities';

/** The rendered State block, with what it holds and what the budget left out. */
export type StateBlock = {
  text: string;
  tokens: number;
  items: { id: string; section: StateSection; score: number }[];
  leftOut: { id: string; score: number }[];
  /** The join of every included item's label. */
  label: Visibility;
};

/** Per-section weights (purpose profiles change them; 1 = neutral, 0 = section off). */
export type StateWeights = Readonly<Record<StateSection, number>>;

/** Input of {@link renderState}. */
export type RenderStateInput = {
  person?: PersonNowView;
  /** The person's display name for the "With …" heading. */
  personName?: string;
  self: SelfNowView;
  since: readonly MindEventItem[];
  nowMs: number;
  tz: string;
  /** When she last talked with this person (in this lane or any); heads the "since" section. */
  lastContactMs?: number;
  budgetTokens: number;
  /**
   * Who will read the output. Every node and event is checked against it
   * again here, whatever the store already filtered: a private node of
   * someone else never reaches the block.
   */
  audience?: Audience;
  /** The lane, for the abilities section (what she may do here). */
  lane?: string;
  /**
   * What went wrong in her last turn in this lane (a tool that failed, a promise that
   * could not be recorded), written by code: one short line under "You", shown when the
   * audience may see its label.
   */
  missed?: { text: string; visibility: Visibility };
  /** Relevance to the conversation's focus by node id (0–1), from the store's working set. */
  relevance?: ReadonlyMap<string, number>;
  weights?: Partial<StateWeights>;
  estimator?: TokenEstimator;
};

/** Statuses after which a node no longer shows (beyond the short "recently done" window). */
const GONE = new Set([
  'closed',
  'dropped',
  'merged',
  'superseded',
  'expired',
  'acknowledged',
  'resolved',
  'wontfix',
]);
/** How something went to them: the words only, or with pictures (never more than went). */
function howGiven(n: { data: Record<string, unknown> }): string {
  const pictures = typeof n.data.pictures === 'number' ? n.data.pictures : 0;
  return pictures > 0
    ? `with ${String(pictures)} ${pictures === 1 ? 'picture' : 'pictures'}`
    : 'as text only (no picture or file went with it)';
}

/** A finished commitment stays visible (short line) this long after it was handed over. */
const RECENT_DONE_MS = 24 * 3_600_000;
/** A situation that ended stays visible ("you can ask how it went") this long. */
const ENDED_SHOWN_MS = 36 * 3_600_000;
/**
 * Finished work not yet given: "not yet given to them", or, when she told them it
 * is ready in a short line, that she offered it and gives it when they want it.
 */
function offeredText(work: MindNodeView, when: (iso: string) => string): string {
  const at = work.data.offeredAt;
  return work.status === 'offered'
    ? `you told them it is ready${typeof at === 'string' ? ` ${when(at)}` : ''}; give it when they want it (do not offer it again)`
    : 'not yet given to them';
}

/** Work text shown with a finished, not yet given commitment. */
const WORK_CHARS = 700;
const LINE_CHARS = 220;
const SINCE_MAX = 8;

const DEFAULT_WEIGHTS: StateWeights = { with_you: 1, since: 1, me: 1, abilities: 1 };

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The work text, line breaks kept (a list stays a list), clipped. */
function workText(text: string, max: number): string {
  const t = text
    .trim()
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const norm = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function str(data: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = data[k];
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

type Candidate = {
  id: string;
  section: StateSection;
  score: number;
  text: string;
  visibility: Visibility;
  /** Lines of the same section render in this order (lower first). */
  order: number;
};

/**
 * Reconcile the person's nodes in code: superseded and merged lines hidden,
 * a finished commitment carries its work, duplicates of the same target fold
 * into one, the due time is the node's one canonical `dueAt`.
 */
function reconcile(
  person: PersonNowView,
  visible: (n: MindNodeView) => boolean,
): {
  commitments: { node: MindNodeView; work?: MindNodeView }[];
  deliverables: MindNodeView[];
  situations: MindNodeView[];
  asks: MindNodeView[];
} {
  const edges: readonly MindEdgeView[] = person.edges ?? [];
  const all = [
    ...person.commitments,
    ...person.deliverables,
    ...person.situations,
    ...person.asks,
  ].filter(visible);
  const byId = new Map(all.map((n) => [n.id, n]));
  const superseded = new Set<string>();
  for (const e of edges)
    if (e.kind === 'supersedes' && byId.has(e.fromId) && byId.has(e.toId)) superseded.add(e.toId);
  for (const n of all) {
    const by = str(n.data, 'supersededBy', 'superseded_by');
    if (by !== undefined && byId.has(by)) superseded.add(n.id);
  }
  const live = (n: MindNodeView): boolean => !superseded.has(n.id);

  // Work that fulfils a commitment: an edge either way, or the deliverable's data.
  const workOf = new Map<string, MindNodeView>();
  for (const d of person.deliverables.filter(visible)) {
    const target =
      edges.find((e) => e.kind === 'fulfils' && e.fromId === d.id)?.toId ??
      edges.find((e) => e.kind === 'produced' && e.toId === d.id)?.fromId ??
      str(d.data, 'commitmentId', 'commitment_id');
    if (target !== undefined && byId.has(target)) workOf.set(target, d);
  }
  const attached = new Set([...workOf.values()].map((d) => d.id));

  // Same target, one line: the most advanced status wins, then the newest.
  const rank: Record<string, number> = {
    delivered: 5,
    fulfilled: 4,
    waiting: 3,
    in_progress: 2,
    open: 1,
  };
  const groups = new Map<string, MindNodeView[]>();
  for (const c of person.commitments.filter(visible).filter(live)) {
    if (c.status === 'merged') continue;
    const key = norm(c.title || c.body);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const commitments = [...groups.values()].flatMap((g) => {
    const best = [...g].sort(
      (a, b) =>
        Number(workOf.has(b.id)) - Number(workOf.has(a.id)) ||
        (rank[b.status] ?? 0) - (rank[a.status] ?? 0) ||
        (a.updatedAt < b.updatedAt ? 1 : -1),
    )[0];
    if (!best) return [];
    const work = workOf.get(best.id) ?? g.map((c) => workOf.get(c.id)).find((w) => w);
    return [{ node: best, ...(work ? { work } : {}) }];
  });
  return {
    commitments,
    deliverables: person.deliverables
      .filter(visible)
      .filter(live)
      .filter((d) => !attached.has(d.id)),
    situations: person.situations.filter(visible).filter(live),
    asks: person.asks.filter(visible).filter(live),
  };
}

/**
 * Render the State block: what is true right now, digested in code, at most
 * `budgetTokens`. Sections: with the person (commitments with their state and
 * finished work, work not yet given, open asks, situations with "already
 * happened" vs "upcoming"), since they last talked, her own focus, results and
 * failures, and her abilities in this lane. Time is always relative plus the
 * local clock; live items never show a bare ISO date.
 */
export function renderState(input: RenderStateInput): StateBlock {
  const est = input.estimator ?? defaultEstimator;
  const { nowMs, tz } = input;
  const w: StateWeights = { ...DEFAULT_WEIGHTS, ...input.weights };
  const visible = (n: { visibility?: Visibility }): boolean =>
    input.audience === undefined || n.visibility === undefined
      ? true
      : canSee(n.visibility, input.audience);
  const rel = (id: string): number => 1 + (input.relevance?.get(id) ?? 0);
  const when = (iso: string): string => digestTime(iso, nowMs, tz);
  const candidates: Candidate[] = [];
  const add = (c: Omit<Candidate, 'score'> & { base: number }): void => {
    const score = c.base * w[c.section] * rel(c.id);
    if (w[c.section] <= 0) return;
    candidates.push({
      id: c.id,
      section: c.section,
      score,
      text: c.text,
      visibility: c.visibility,
      order: c.order,
    });
  };

  // ---- With the person ----------------------------------------------------
  if (input.person) {
    const r = reconcile(input.person, visible);
    for (const { node: c, work } of r.commitments) {
      const title = clip(c.title || c.body, 160);
      const given = work?.deliveredAt ?? c.deliveredAt;
      if (GONE.has(c.status) && !(given && nowMs - Date.parse(given) <= RECENT_DONE_MS)) continue;
      if (work && !given) {
        const doneAt = str(work.data, 'fulfilledAt') ?? work.createdAt;
        add({
          id: c.id,
          section: 'with_you',
          base: 1,
          order: 0,
          visibility: both(c.visibility, work.visibility),
          text: `- [${c.id}] you promised: ${title}. State: done ${when(doneAt)}, ${offeredText(work, when)}. The finished work [${work.id}]${work.title ? ` "${clip(work.title, 80)}"` : ''}:\n${workText(work.body, WORK_CHARS)}`,
        });
        continue;
      }
      if (given) {
        if (nowMs - Date.parse(given) > RECENT_DONE_MS) continue;
        add({
          id: c.id,
          section: 'with_you',
          base: 0.4,
          order: 3,
          visibility: c.visibility,
          text: `- [${c.id}] you promised: ${title}. State: done and given ${when(given)}, ${howGiven(work ?? c)}.`,
        });
        continue;
      }
      if (c.status === 'fulfilled') {
        add({
          id: c.id,
          section: 'with_you',
          base: 0.8,
          order: 1,
          visibility: c.visibility,
          text: `- [${c.id}] you promised: ${title}. State: done ${when(c.updatedAt)}; not yet told them.`,
        });
        continue;
      }
      const state =
        c.status === 'waiting'
          ? 'waiting on them or someone else'
          : c.status === 'in_progress'
            ? 'in progress'
            : 'not started';
      let due = '';
      let base = 0.6;
      const dueAt = c.dueAt ?? undefined;
      if (dueAt !== undefined) {
        const ms = Date.parse(dueAt) - nowMs;
        if (ms < 0) {
          due = ` Overdue: it was due ${when(dueAt)}.`;
          base = 0.95;
        } else {
          due = ` Due ${when(dueAt)}.`;
          base = ms <= 24 * 3_600_000 ? 0.9 : 0.65;
        }
      }
      add({
        id: c.id,
        section: 'with_you',
        base,
        order: 1,
        visibility: c.visibility,
        text: `- [${c.id}] you promised: ${title}. State: ${state}.${due}`,
      });
    }
    for (const d of r.deliverables) {
      const givenAt = d.deliveredAt ?? null;
      if (givenAt !== null && nowMs - Date.parse(givenAt) <= RECENT_DONE_MS) {
        // What she handed over lately, and how: so asked about it she says what really went.
        add({
          id: d.id,
          section: 'with_you',
          base: 0.4,
          order: 3,
          visibility: d.visibility,
          text: `- [${d.id}] you handed over ${when(givenAt)}, ${howGiven(d)}: ${clip(d.title, 100)}`,
        });
        continue;
      }
      if (givenAt !== null || GONE.has(d.status) || d.status === 'delivered') continue;
      add({
        id: d.id,
        section: 'with_you',
        base: 0.95,
        order: 0,
        visibility: d.visibility,
        text: `- [${d.id}] ready for them, ${offeredText(d, when)} (made ${when(d.createdAt)}): ${clip(d.title, 100)}\n${workText(d.body, WORK_CHARS)}`,
      });
    }
    for (const a of r.asks) {
      if (a.status !== 'pending' && a.status !== 'asked') continue;
      const asked = str(a.data, 'askedAt');
      add({
        id: a.id,
        section: 'with_you',
        base: 0.7,
        order: 2,
        visibility: a.visibility,
        text:
          a.status === 'asked'
            ? `- [${a.id}] you asked them: ${clip(a.title || a.body, 160)} (asked ${asked ? when(asked) : 'earlier'}; no answer yet, do not ask again)`
            : `- [${a.id}] you want to ask them: ${clip(a.title || a.body, 160)}`,
      });
    }
    for (const s of r.situations) {
      if (GONE.has(s.status)) continue;
      const start = str(s.data, 'validFrom', 'valid_from', 'startsAt') ?? s.dueAt ?? undefined;
      const end = s.endsAt ?? str(s.data, 'validUntil', 'valid_until');
      const title = clip(s.title || s.body, 160);
      if (s.status === 'ended' || (end !== undefined && isPast(end, nowMs))) {
        const endedAt = end ?? s.updatedAt;
        if (nowMs - Date.parse(endedAt) > ENDED_SHOWN_MS) continue;
        add({
          id: s.id,
          section: 'with_you',
          base: 0.6,
          order: 5,
          visibility: s.visibility,
          text: `- [${s.id}] already happened: ${title} (ended ${when(endedAt)}). Not pending; you can ask how it went.`,
        });
      } else if (start !== undefined && !isPast(start, nowMs)) {
        const soon = Date.parse(start) - nowMs <= 24 * 3_600_000;
        add({
          id: s.id,
          section: 'with_you',
          base: soon ? 0.75 : 0.5,
          order: 4,
          visibility: s.visibility,
          text: `- [${s.id}] upcoming: ${title} (starts ${when(start)}${end !== undefined ? `, until ${localClock(Date.parse(end), nowMs, tz)}` : ''}).`,
        });
      } else {
        add({
          id: s.id,
          section: 'with_you',
          base: 0.85,
          order: 4,
          visibility: s.visibility,
          text: `- [${s.id}] going on now: ${title}${end !== undefined ? ` (until ${localClock(Date.parse(end), nowMs, tz)}, ${spanText(Date.parse(end) - nowMs)} left)` : ''}.`,
        });
      }
    }
  }

  // ---- Since you last talked ------------------------------------------------
  {
    const latest = new Map<string, MindEventItem>();
    for (const e of input.since) {
      if (!visible(e)) continue;
      if (input.lastContactMs !== undefined && Date.parse(e.ts) <= input.lastContactMs) continue;
      const prev = latest.get(e.nodeId);
      if (!prev || prev.ts < e.ts) latest.set(e.nodeId, e);
    }
    const events = [...latest.values()].sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, SINCE_MAX);
    events.forEach((e, i) => {
      const summary = e.summary !== '' ? `: ${clip(e.summary, LINE_CHARS)}` : '';
      add({
        id: `${e.nodeId}@${e.ts}`,
        section: 'since',
        base: 0.55 - i * 0.03,
        order: -Date.parse(e.ts),
        visibility: e.visibility ?? PUBLIC,
        text: `- ${when(e.ts)}: ${clip(e.title, 100)} (${e.type})${summary}`,
      });
    });
  }

  // ---- Me ----------------------------------------------------------------------
  {
    const self = input.self;
    const missed = input.missed;
    if (missed && missed.text.trim() !== '' && visible(missed))
      add({
        id: 'missed:last',
        section: 'me',
        base: 0.9,
        order: -1,
        visibility: missed.visibility,
        text: `- last time here: ${clip(missed.text, LINE_CHARS)}`,
      });
    for (const n of self.introductions.filter(visible))
      add({
        id: n.id,
        section: 'me',
        base: 0.8,
        order: 0,
        visibility: n.visibility,
        text: `- new for you: ${clip(n.title, 100)}: ${clip(n.body, 300)}`,
      });
    self.focus.filter(visible).forEach((n, i) => {
      add({
        id: n.id,
        section: 'me',
        base: 0.5 - i * 0.05,
        order: 1,
        visibility: n.visibility,
        text: `- [${n.id}] on your mind (${n.type}): ${clip(n.title, 120)}`,
      });
    });
    self.results.filter(visible).forEach((n, i) => {
      add({
        id: n.id,
        section: 'me',
        base: 0.55 - i * 0.05,
        order: 2,
        visibility: n.visibility,
        text: `- [${n.id}] you found out (${when(n.updatedAt)}): ${clip(n.title, 100)}${n.body !== '' ? `: ${clip(n.body, LINE_CHARS)}` : ''}`,
      });
    });
    for (const g of self.gaps.filter(visible)) {
      if (GONE.has(g.status)) continue;
      const count = typeof g.data.count === 'number' ? ` (${String(g.data.count)} times)` : '';
      add({
        id: g.id,
        section: 'me',
        base: 0.6,
        order: 3,
        visibility: g.visibility,
        text: `- [${g.id}] something you could not do${count}: ${clip(g.title || g.body, 160)}`,
      });
    }
  }

  // ---- Abilities in this lane ------------------------------------------------------
  {
    const can: string[] = [];
    let canVis: Visibility = PUBLIC;
    for (const c of input.self.capabilities.filter(visible)) {
      const name = clip(str(c.data, 'name') ?? c.title, 60);
      const lanes = c.data.lanes as { allow?: unknown; deny?: unknown } | undefined;
      const here = input.lane === undefined || laneAllowed(input.lane, lanes);
      if (c.status === 'missing') {
        add({
          id: c.id,
          section: 'abilities',
          base: 0.4,
          order: 2,
          visibility: c.visibility,
          text: `- missing: ${name}. You cannot do this at all right now.`,
        });
      } else if (!here) {
        add({
          id: c.id,
          section: 'abilities',
          base: 0.5,
          order: 1,
          visibility: c.visibility,
          text: `- not here: ${name}. Hand it to your background self (make it a promise) instead of saying you cannot.`,
        });
      } else if (c.status === 'degraded') {
        const code = str(c.data, 'lastError', 'last_error');
        add({
          id: c.id,
          section: 'abilities',
          base: 0.55,
          order: 1,
          visibility: c.visibility,
          text: `- unreliable lately: ${name}${code !== undefined ? ` (last error: ${clip(code, 60)})` : ''}.`,
        });
      } else {
        can.push(name);
        const j = joinTaint(canVis, c.visibility);
        if (j.ok) canVis = j.value;
      }
    }
    if (can.length > 0)
      add({
        id: 'abilities:can',
        section: 'abilities',
        base: 0.35,
        order: 0,
        visibility: canVis,
        text: `- you can here: ${can.join(', ')}.`,
      });
  }

  // ---- Fit the budget ------------------------------------------------------------------
  const heading = (s: StateSection): string => {
    switch (s) {
      case 'with_you':
        return `With ${input.personName ?? 'them'}:`;
      case 'since':
        return input.lastContactMs !== undefined
          ? `Since you last talked (${digestTime(new Date(input.lastContactMs).toISOString(), nowMs, tz)}):`
          : 'Lately:';
      case 'me':
        return 'You:';
      case 'abilities':
        return 'What you can do here (the rest goes to your background self):';
    }
  };
  const INTRO =
    '## State\nWhat is true right now, worked out by code from your memory. Times are already computed; trust them over older lines in the conversation. Ids are for tools.';
  const fixed = est.estimate(INTRO) + 20;
  let used = fixed;
  const chosen: Candidate[] = [];
  const leftOut: { id: string; score: number }[] = [];
  const sectionsUsed = new Set<StateSection>();
  for (const c of [...candidates].sort((a, b) => b.score - a.score)) {
    const t = est.estimate(c.text) + 1 + (sectionsUsed.has(c.section) ? 0 : 12);
    if (used + t > input.budgetTokens) {
      leftOut.push({ id: c.id, score: round(c.score) });
      continue;
    }
    used += t;
    sectionsUsed.add(c.section);
    chosen.push(c);
  }
  let label: Visibility = PUBLIC;
  for (const c of chosen) {
    const j = joinTaint(label, c.visibility);
    if (j.ok) label = j.value;
  }
  if (chosen.length === 0) return { text: '', tokens: 0, items: [], leftOut, label };

  const order: StateSection[] = ['with_you', 'since', 'me', 'abilities'];
  const dataPart: string[] = [];
  const trusted: string[] = [];
  for (const s of order) {
    const lines = chosen
      .filter((c) => c.section === s)
      .sort((a, b) => a.order - b.order || b.score - a.score)
      .map((c) => c.text);
    if (lines.length === 0) continue;
    // Abilities come from the capability manifests (code and owner), the rest from memory.
    (s === 'abilities' ? trusted : dataPart).push([heading(s), ...lines].join('\n'));
  }
  const text = [
    INTRO,
    ...(dataPart.length > 0
      ? [`<data source="state">\n${escapeData(dataPart.join('\n'))}\n</data>`]
      : []),
    ...trusted,
  ].join('\n');
  return {
    text,
    tokens: est.estimate(text),
    items: chosen.map((c) => ({ id: c.id, section: c.section, score: round(c.score) })),
    leftOut,
    label,
  };
}

/** The stricter of two labels; when they share nobody, the first (the caller checks both separately). */
function both(a: Visibility, b: Visibility): Visibility {
  const j = joinTaint(a, b);
  return j.ok ? j.value : a;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Whether a capability may be used in `lane`: a `deny` pattern wins, then an
 * `allow` list (absent: everywhere). A pattern matches the lane exactly or as
 * a prefix (`discord:dm:` or `discord:dm:*`).
 */
export function laneAllowed(
  lane: string,
  lanes: { allow?: unknown; deny?: unknown } | undefined,
): boolean {
  const list = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const match = (p: string): boolean => {
    const prefix = p.endsWith('*') ? p.slice(0, -1) : p;
    return lane === p || lane.startsWith(prefix);
  };
  if (list(lanes?.deny).some(match)) return false;
  const allow = list(lanes?.allow);
  return allow.length === 0 || allow.some(match);
}
