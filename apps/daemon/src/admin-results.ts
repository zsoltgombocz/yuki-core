import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_REQUEST_ID, adminResultSchema, type AdminResult } from '@yuki/observability';

/** Dependencies of {@link createAdminResultsReader}. */
export type AdminResultsDeps = {
  /** `<web.admin_dir>/results`, written by root. */
  dir: string;
  /** The newest `processedAt` (epoch ms) already logged, undefined before the first. */
  cursor: () => number | undefined;
  setCursor: (ms: number) => void;
  /** Record one activity log notice (codes only). */
  notice: (n: { type: 'admin_request' } & Record<string, unknown>) => void;
};

/** Reads root's admin request results into the activity log. */
export interface AdminResultsReader {
  /** Log every result newer than the cursor, oldest first; returns how many. Never throws. */
  poll(): number;
}

/**
 * The daemon's side of the admin audit: root never writes
 * Yuki's database, so the daemon reads the result files root left in the
 * admin dir and appends one activity log line per request (action, short
 * id, status, code, number of files). Invalid files are skipped.
 */
export function createAdminResultsReader(deps: AdminResultsDeps): AdminResultsReader {
  return {
    poll() {
      let names: string[];
      try {
        names = readdirSync(deps.dir);
      } catch {
        return 0;
      }
      const after = deps.cursor() ?? 0;
      const fresh: { ms: number; r: AdminResult }[] = [];
      for (const name of names) {
        const id = name.endsWith('.json') ? name.slice(0, -5) : '';
        if (!ADMIN_REQUEST_ID.test(id)) continue;
        try {
          const r = adminResultSchema.safeParse(
            JSON.parse(readFileSync(join(deps.dir, name), 'utf8')),
          );
          if (!r.success || r.data.id !== id) continue;
          const ms = Date.parse(r.data.processedAt);
          if (ms > after) fresh.push({ ms, r: r.data });
        } catch {
          // Unreadable or not JSON: skipped.
        }
      }
      fresh.sort((a, b) => a.ms - b.ms || a.r.id.localeCompare(b.r.id));
      for (const { r } of fresh)
        deps.notice({
          type: 'admin_request',
          action: r.action,
          request: r.id.slice(0, 8),
          status: r.status,
          code: r.code,
          count: (r.changed?.length ?? 0) + (r.removed?.length ?? 0),
        });
      const last = fresh.at(-1);
      if (last) deps.setCursor(last.ms);
      return fresh.length;
    },
  };
}
