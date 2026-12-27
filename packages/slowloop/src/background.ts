import type { Visibility } from '@yuki/events';
import type { PersonId } from '@yuki/kernel';
import type { Audience } from '@yuki/memory';

/** A background-role agent run of the slow loop (built by the daemon: context + agent). */
export type BackgroundRun = (input: {
  /** Job label (`heartbeat`, `nightly`, …), also the run's purpose. */
  job: string;
  instruction: string;
  /** What the run may read and who could see its output (its compartment). */
  audience: Audience;
  /** The person the run is about, if any (people_threads, a promise, a compartment). */
  person?: { id: PersonId; name: string };
  /** Model role: `background` by default; the nightly activity log paragraph uses `chat`. */
  role?: 'background' | 'chat';
  /** Tools off: one plain answer (summaries, activity log paragraphs). */
  noTools?: boolean;
  /** Tools not offered in this run (code does that step itself, e.g. the heartbeat's today line). */
  excludeTools?: readonly string[];
  /** Only these tools are offered (research runs: search, fetch and notes). */
  onlyTools?: readonly string[];
  /** `mind` for the inner life's own runs (research): they count toward its budget share. */
  origin?: 'mind';
  /** The mind's commitment the run works on (a missing capability that blocks it becomes an ask). */
  commitmentId?: string;
  /** Aborts the run (the unified scheduler yields to a conversation); the outcome is then `aborted`. */
  signal?: AbortSignal;
}) => Promise<BackgroundResult>;

/** What a background run returned. */
export type BackgroundResult = {
  runId: string;
  outcome: string;
  /** The final reply text, if any. */
  reply?: string;
  toolCalls: { name: string; ok: boolean }[];
  /** The run's final taint. */
  taint: Visibility;
};

/** The last `{ … }` JSON object in a reply, if it parses. */
export function lastJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  const cleaned = text.replace(/```(?:json)?/g, '');
  for (let end = cleaned.lastIndexOf('}'); end >= 0; end = cleaned.lastIndexOf('}', end - 1)) {
    for (
      let start = cleaned.lastIndexOf('{', end);
      start >= 0;
      start = cleaned.lastIndexOf('{', start - 1)
    ) {
      try {
        const v: unknown = JSON.parse(cleaned.slice(start, end + 1));
        if (typeof v === 'object' && v !== null && !Array.isArray(v))
          return v as Record<string, unknown>;
      } catch {
        // keep looking further left
      }
    }
  }
  return undefined;
}
