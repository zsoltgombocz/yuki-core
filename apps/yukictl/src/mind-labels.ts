import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIdGenerator, createNullLogger, type Clock, type Config } from '@yuki/kernel';
import {
  createBudgetGuard,
  createLlmClient,
  createOpenRouterBackend,
  type ModelBackend,
} from '@yuki/llm';
import {
  createLlmCallRepository,
  createMindLabelStore,
  migrate,
  openDatabase,
  type Db,
} from '@yuki/memory';
import { createMindLabeller, MIND_LABEL_PURPOSE } from '@yuki/slowloop';

/** Dependencies of {@link mindLabelsCommand}. */
export type MindLabelsDeps = {
  clock: Clock;
  out: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** The config file, passed on when the command re-runs itself with the service's secrets. */
  configFile: string;
  /** Injected in tests; otherwise OpenRouter with the key from the environment. */
  backend?: ModelBackend;
  dbFile?: string;
  /** Whether this process is root (re-run as yuki with `/etc/yuki/env`); injectable for tests. */
  isRoot?: boolean;
};

/** Rough tokens per node and per call, for the estimate only (the real cost is recorded). */
const EST_INPUT_PER_NODE = 110;
const EST_OUTPUT_PER_NODE = 15;
const EST_INPUT_PER_CALL = 250;

/** Cost of the calls this command made (from `llm_calls`, since it started). */
function spentSince(db: Db, sinceIso: string): { calls: number; usd: number } {
  const r = db
    .prepare<[string, string], { calls: number; usd: number | null }>(
      'SELECT COUNT(*) AS calls, SUM(cost_usd) AS usd FROM llm_calls WHERE purpose = ? AND ts >= ?',
    )
    .get(MIND_LABEL_PURPOSE, sinceIso);
  return { calls: r?.calls ?? 0, usd: r?.usd ?? 0 };
}

/**
 * `yukictl mind labels [status] | fill [--limit N] [--dry-run]`: the short labels of her mind's
 * nodes on the owner's Mind page. `status` counts them; `fill` labels the nodes that have none
 * (resumable: run it again to go on), through the guarded client, so each call is recorded with
 * its cost and the daily budget guard applies: when it refuses, the fill stops and says so.
 * Without the model key in this environment, root re-runs it as yuki with `/etc/yuki/env`.
 */
export async function mindLabelsCommand(
  config: Config,
  sub: string | undefined,
  opts: { limit?: number; dryRun: boolean; json: boolean },
  deps: MindLabelsDeps,
): Promise<number> {
  const { out } = deps;
  if (sub !== undefined && sub !== 'status' && sub !== 'fill') {
    out('usage: yukictl mind labels [status] | fill [--limit N] [--dry-run]');
    return 2;
  }
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const m = migrate(db, { clock: deps.clock });
    if (!m.ok) {
      out(`the database could not be migrated: ${m.error.message}`);
      return 1;
    }
    const store = createMindLabelStore(db);
    const counts = store.counts();
    const todo = Math.min(counts.pending, opts.limit ?? counts.pending);
    if (sub === undefined || sub === 'status' || opts.dryRun) {
      const model = config.llm.roles.utility.model;
      const price = config.llm.prices[model];
      const calls = Math.ceil(todo / 40);
      const estimate =
        price === undefined
          ? null
          : ((todo * EST_INPUT_PER_NODE + calls * EST_INPUT_PER_CALL) * price.input_per_mtok +
              todo * EST_OUTPUT_PER_NODE * price.output_per_mtok) /
            1_000_000;
      if (opts.json)
        out(JSON.stringify({ ...counts, wouldLabel: todo, calls, model, estimateUsd: estimate }));
      else {
        out(
          `${String(counts.labelled)} of ${String(counts.shown)} nodes on the map have a label; ${String(counts.pending)} wait.`,
        );
        if (todo > 0)
          out(
            `fill would label ${String(todo)} in about ${String(calls)} calls to ${model}${estimate !== null ? `, about $${estimate.toFixed(3)}` : ' (no price in llm.prices: the provider reports the cost)'}.`,
          );
      }
      return 0;
    }
    if (todo === 0) {
      out('nothing to label');
      return 0;
    }
    const backend = deps.backend ?? backendOf(config, deps.env, deps.clock);
    if (typeof backend === 'string') {
      if (deps.isRoot ?? process.getuid?.() === 0) return reRunAsYuki(config, opts, deps);
      out(backend);
      return 1;
    }
    const calls = createLlmCallRepository(db, {
      clock: deps.clock,
      ids: createIdGenerator({ clock: deps.clock }),
    });
    const llm = createLlmClient({
      backend,
      config: config.llm,
      budget: createBudgetGuard({
        config: { timezone: config.timezone, llm: config.llm },
        calls,
        clock: deps.clock,
        notify: () => undefined,
      }),
      calls,
      clock: deps.clock,
      logger: createNullLogger(),
      notify: () => undefined,
    });
    const started = deps.clock.now().toISOString();
    const r = await createMindLabeller({ llm, store }).run(todo);
    const spent = spentSince(db, started);
    const line = {
      labelled: r.labelled,
      without: r.skipped,
      calls: spent.calls,
      costUsd: Number(spent.usd.toFixed(4)),
      left: store.counts().pending,
      ...(r.stopped !== undefined ? { stopped: r.stopped } : {}),
    };
    if (opts.json) out(JSON.stringify(line));
    else {
      out(
        `labelled ${String(line.labelled)}, ${String(line.without)} left to the page's own label; ${String(line.calls)} calls, $${line.costUsd.toFixed(4)}; ${String(line.left)} still wait.`,
      );
      if (r.stopped !== undefined)
        out(
          r.stopped === 'budget_exceeded'
            ? 'stopped: the daily budget is used up. Run it again tomorrow to go on.'
            : `stopped: ${r.stopped}. Run it again to go on.`,
        );
    }
    return r.stopped === undefined || r.stopped === 'budget_exceeded' ? 0 : 1;
  } finally {
    db.close();
  }
}

function backendOf(config: Config, env: NodeJS.ProcessEnv, clock: Clock): ModelBackend | string {
  if (config.llm.provider !== 'openrouter') return 'labels need llm.provider: openrouter';
  const apiKey = env[config.llm.api_key_env];
  if (apiKey === undefined || apiKey === '')
    return `environment variable ${config.llm.api_key_env} is not set (run it as root: sudo yukictl mind labels fill)`;
  return createOpenRouterBackend({ apiKey, baseUrl: config.llm.base_url, clock });
}

/**
 * Root has no model key in its environment: run the same fill as yuki in a transient unit that
 * loads `/etc/yuki/env` like the daemon's, so the key reaches the process only through its
 * environment (never a command line, never this output).
 */
function reRunAsYuki(
  config: Config,
  opts: { limit?: number; json: boolean },
  deps: MindLabelsDeps,
): number {
  if (!existsSync('/etc/yuki/env')) {
    deps.out('/etc/yuki/env is not there: the model key is not available here');
    return 1;
  }
  const r = spawnSync(
    'systemd-run',
    [
      '--wait',
      '--pipe',
      '--quiet',
      '--collect',
      '--uid=yuki',
      '--gid=yuki',
      '-p',
      'EnvironmentFile=/etc/yuki/env',
      '-p',
      `WorkingDirectory=${config.paths.data_dir}`,
      process.execPath,
      fileURLToPath(new URL('./main.js', import.meta.url)),
      'mind',
      'labels',
      'fill',
      ...(opts.limit !== undefined ? ['--limit', String(opts.limit)] : []),
      ...(opts.json ? ['--json'] : []),
      '--config',
      deps.configFile,
    ],
    { stdio: 'inherit' },
  );
  return r.status ?? 1;
}
