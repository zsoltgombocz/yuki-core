import { zonedParts, zonedToUtc, type Clock } from '@yuki/kernel';
import type { ActivityLogEntry } from '@yuki/memory';

/** An activity log entry before it is stored. */
type EntryDraft = Omit<ActivityLogEntry, 'id' | 'time'>;

/** Dependencies of {@link createNaploSummaries}. */
export type ActivityLogSummariesDeps = {
  clock: Clock;
  timezone: string;
  /** Tool calls per tool since an ISO time (names and counts only). */
  toolCounts: (sinceIso: string) => { tool: string; calls: number; failed: number }[];
  /** LLM spend since epoch ms, by role. */
  spendSince: (sinceMs: number) => { total: number; byRole: Record<string, number> };
  /** How often a cost line may be written (when the spend changed). */
  costEveryMs: number;
};

/** Periodic summary lines of the activity log (🔧 tools and 💸 cost). */
export interface ActivityLogSummaries {
  /** Lines due now: tool use since the last call, and today's cost when due and changed. */
  collect(): EntryDraft[];
}

/**
 * Tool and cost summaries for the activity log. Tool lines carry names and counts
 * only, never arguments (they can hold private content); the cost line is
 * today's spend by role.
 */
export function createNaploSummaries(deps: ActivityLogSummariesDeps): ActivityLogSummaries {
  let toolsSince = deps.clock.now().toISOString();
  let lastCostMs = Number.NEGATIVE_INFINITY;
  let lastCostTotal: number | undefined;
  const usd = (n: number): string => n.toFixed(2);
  return {
    collect() {
      const out: EntryDraft[] = [];
      const now = deps.clock.now();
      const counts = deps.toolCounts(toolsSince);
      toolsSince = now.toISOString();
      if (counts.length > 0) {
        const text = counts
          .map(
            (c) =>
              `${c.tool}${c.calls > 1 ? ` ×${String(c.calls)}` : ''}${c.failed > 0 ? ` (${String(c.failed)} failed)` : ''}`,
          )
          .join(', ');
        out.push(entry('tools', 'tools_summary', `🔧 ${text}`));
      }
      if (now.getTime() - lastCostMs >= deps.costEveryMs) {
        const p = zonedParts(now, deps.timezone);
        const midnight = zonedToUtc(
          { year: p.year, month: p.month, day: p.day, hour: 0, minute: 0 },
          deps.timezone,
        );
        const spend = deps.spendSince(midnight.getTime());
        const total = Math.round(spend.total * 100) / 100;
        if (total !== lastCostTotal && spend.total > 0) {
          const roles = Object.entries(spend.byRole)
            .filter(([, v]) => v >= 0.005)
            .sort((a, b) => b[1] - a[1])
            .map(([r, v]) => `${r} ${usd(v)}`)
            .join(' · ');
          out.push(
            entry(
              'cost',
              'cost_summary',
              `💸 today $${usd(spend.total)}${roles !== '' ? ` (${roles})` : ''}`,
            ),
          );
          lastCostTotal = total;
          lastCostMs = now.getTime();
        }
      }
      return out;
    },
  };
}

function entry(category: EntryDraft['category'], type: string, text: string): EntryDraft {
  return { category, type, lane: null, runId: null, text, link: null };
}
