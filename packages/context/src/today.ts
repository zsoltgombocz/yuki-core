import { formatHhMm, type ChannelId, type MemoryId, type PersonId } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import type { DayEvent, MemoryRecord, MessageRecord } from '@yuki/memory';
import type { LaneNamer } from './lanes.js';
import type { TokenEstimator } from './tokens.js';
import { dataBlock } from './wrap.js';

/** Longest message text shown in Today. */
export const TODAY_MESSAGE_CHARS = 400;

/** One line of the Today layer. */
export type TodayItem = {
  /** Chronological sort key (ISO). */
  ts: string;
  /** 1: lanes the speaker took part in · 2: Yuki's own day · 3: other visible items. */
  group: 1 | 2 | 3;
  line: string;
  visibility: Visibility;
  /** Messages this line covers (a message, or every message of a summarized segment). */
  messageIds: string[];
  /** The memory shown (segment summary or today log). */
  memoryId?: MemoryId;
};

/** Inputs of {@link collectToday}; everything is already filtered for the audience. */
export type TodaySources = {
  messages: readonly MessageRecord[];
  /** Visible summaries of closed segments, by segment id. */
  summaries: ReadonlyMap<string, MemoryRecord>;
  todayLogs: readonly MemoryRecord[];
  events: readonly DayEvent[];
  /** Lanes the speaker wrote in today. */
  participated: ReadonlySet<ChannelId>;
  laneName: LaneNamer;
  nameOf: (id: PersonId | null) => string;
  /** The persona's own name in speaker labels. */
  selfName?: string;
  tz: string;
};

const vis = (v: Visibility): string => (v.kind === 'public' ? 'public' : 'private');
const cut = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n)}…` : t);

/**
 * Every Today candidate in priority order: group, then newest first.
 * Deterministic; no model call.
 */
export function collectToday(src: TodaySources): TodayItem[] {
  const hhmm = (iso: string): string => formatHhMm(new Date(iso), src.tz);
  const items: TodayItem[] = [];
  const done = new Set<string>();
  for (const m of src.messages) {
    if (done.has(m.id)) continue;
    const lane = src.laneName(m.channel);
    const where = `${lane.platform} ${lane.name}`;
    const group = src.participated.has(m.channel) ? 1 : 3;
    const summary = m.segmentId === null ? undefined : src.summaries.get(m.segmentId);
    if (summary && m.segmentId !== null) {
      const segMsgs = src.messages.filter((x) => x.segmentId === m.segmentId);
      for (const x of segMsgs) done.add(x.id);
      const last = segMsgs.at(-1) ?? m;
      items.push({
        ts: m.ts,
        group,
        line: `${hhmm(m.ts)}-${hhmm(last.ts)} ${where} (${vis(summary.visibility)}) [summary] ${summary.content}`,
        visibility: summary.visibility,
        messageIds: segMsgs.map((x) => x.id),
        memoryId: summary.id,
      });
      continue;
    }
    done.add(m.id);
    const speaker = m.role === 'yuki' ? (src.selfName ?? 'Yuki') : src.nameOf(m.personId);
    items.push({
      ts: m.ts,
      group,
      line: `${hhmm(m.ts)} ${where} (${vis(m.visibility)}) ${speaker}: ${cut(m.text, TODAY_MESSAGE_CHARS)}`,
      visibility: m.visibility,
      messageIds: [m.id],
    });
  }
  for (const t of src.todayLogs) {
    const lead = /^(\d{2}:\d{2})\s+(.*)$/s.exec(t.content);
    items.push({
      ts: t.createdAt,
      group: 2,
      line: lead
        ? `${lead[1] ?? ''} [own] ${lead[2] ?? ''}`
        : `${hhmm(t.createdAt)} [own] ${t.content}`,
      visibility: t.visibility,
      messageIds: [],
      memoryId: t.id,
    });
  }
  for (const e of src.events) {
    items.push({
      ts: e.ts,
      group: 2,
      line: `${hhmm(e.ts)} [event] ${e.text}`,
      visibility: e.visibility,
      messageIds: [],
    });
  }
  return items.sort((a, b) => a.group - b.group || (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
}

/** Greedy selection in priority order within `budget` tokens; returns the selection order. */
export function selectToday(
  candidates: readonly TodayItem[],
  budget: number,
  est: TokenEstimator,
): TodayItem[] {
  const out: TodayItem[] = [];
  let used = est.estimate(renderToday([], '')) + 10;
  for (const c of candidates) {
    const t = est.estimate(c.line) + 1;
    if (used + t > budget) continue;
    out.push(c);
    used += t;
  }
  return out;
}

/** Render the selected items oldest first as one data block. */
export function renderToday(selected: readonly TodayItem[], date: string): string {
  if (selected.length === 0) return '';
  const lines = [...selected]
    .sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
    .map((i) => i.line);
  return `## Today\n${dataBlock('today', { date }, lines.join('\n'))}`;
}
