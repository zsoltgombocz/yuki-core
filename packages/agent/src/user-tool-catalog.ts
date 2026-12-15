import type { JobRepository } from '@yuki/memory';
import {
  diffUserTools,
  scanUserTools,
  type RejectedUserTool,
  type UserTool,
  type UserToolChange,
  type UserToolLimits,
} from './user-tools.js';

/** The current user tools. */
export interface UserToolCatalog {
  list(): readonly UserTool[];
  get(name: string): UserTool | undefined;
  /** Rescan the workspace; changes go to the activity log. */
  reload(): { tools: readonly UserTool[]; changes: UserToolChange[]; rejected: RejectedUserTool[] };
}

/** Job name under which the last scan is kept (so a restart does not re-announce every tool). */
const SNAPSHOT_JOB = 'user_tools';

type Snapshot = Record<string, { hash: string; lines: number }>;

/**
 * The user tool catalog: empty until the first {@link UserToolCatalog.reload}
 * (the daemon calls it once the tool registry exists, then on `tools_reload`).
 * The last scan is stored in `jobs` so only real changes are announced;
 * rejected manifests are announced with their directory and reason count.
 */
export function createUserToolCatalog(deps: {
  workspaceDir: string;
  limits: UserToolLimits;
  /** Names of the built-in tools (asked at each scan; a user tool may not reuse one). */
  builtinNames: () => readonly string[];
  jobs: Pick<JobRepository, 'get' | 'saveState'>;
  notify: (n: { type: string } & Record<string, unknown>) => void;
}): UserToolCatalog {
  let tools: UserTool[] = [];
  const reload: UserToolCatalog['reload'] = () => {
    const scan = scanUserTools(deps.workspaceDir, {
      ...deps.limits,
      builtinNames: deps.builtinNames(),
    });
    const raw = deps.jobs.get(SNAPSHOT_JOB)?.state;
    const before: Snapshot = typeof raw === 'object' && raw !== null ? (raw as Snapshot) : {};
    const changes = diffUserTools(before, scan.tools);
    for (const c of changes) deps.notify({ ...c });
    for (const r of scan.rejected)
      deps.notify({
        type: 'user_tool_rejected',
        kind: r.dir.replace(/^tools\//, ''),
        count: r.reasons.length,
      });
    tools = scan.tools;
    deps.jobs.saveState(
      SNAPSHOT_JOB,
      Object.fromEntries(scan.tools.map((t) => [t.name, { hash: t.hash, lines: t.lines }])),
    );
    return { tools, changes, rejected: scan.rejected };
  };
  return {
    list: () => tools,
    get: (name) => tools.find((t) => t.name === name),
    reload,
  };
}
