import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '@yuki/kernel';
import {
  ADMIN_REQUEST_ID,
  adminResultSchema,
  type DoctorSummary,
  type InitiativeNow,
  type MindApiProviders,
  type Status,
} from '@yuki/observability';

/**
 * `/status.initiative`: `!pause slow` (until resumed) or the admin's pause (maybe timed),
 * and quiet from the daemon's mode or the admin's timed quiet.
 */
export function initiativeStatus(
  slowPaused: boolean,
  mode: string,
  owner: InitiativeNow,
): NonNullable<Status['initiative']> {
  return {
    paused: slowPaused || owner.paused,
    until: slowPaused ? null : owner.pausedUntil,
    quiet: mode === 'quiet' || owner.quiet,
  };
}

/**
 * The last doctor check root left in the admin results (`doctor_run` from the web, or an
 * automatic run that writes the same result file); undefined when there is none. Reads
 * codes and check names only.
 */
export function lastDoctorResult(resultsDir: string): DoctorSummary | undefined {
  let names: string[];
  try {
    names = readdirSync(resultsDir);
  } catch {
    return undefined;
  }
  let best: DoctorSummary | undefined;
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -5) : '';
    if (!ADMIN_REQUEST_ID.test(id)) continue;
    try {
      const r = adminResultSchema.safeParse(
        JSON.parse(readFileSync(join(resultsDir, name), 'utf8')),
      );
      if (!r.success || r.data.action !== 'doctor_run' || r.data.checks === undefined) continue;
      if (best !== undefined && best.at >= r.data.processedAt) continue;
      best = {
        at: r.data.processedAt,
        passed: r.data.checks.filter((c) => c.ok).length,
        failed: r.data.checks.filter((c) => !c.ok).map((c) => c.name),
        automatic: false,
      };
    } catch {
      // Unreadable or not JSON: skipped.
    }
  }
  return best;
}

/**
 * The monitor providers the daemon has now. The loop adds `stimuli` and `fronts`, the mind
 * store `mind`, when they run in this process (pass them in `live`).
 */
export function createDaemonMindApi(
  config: Config,
  live: Pick<
    MindApiProviders,
    'stimuli' | 'fronts' | 'mind' | 'update' | 'today' | 'attention'
  > = {},
): MindApiProviders {
  const results = join(config.web.admin_dir, 'results');
  return {
    ...live,
    ...(config.web.enabled ? { doctor: () => lastDoctorResult(results) } : {}),
  };
}
