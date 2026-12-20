import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createLaneNamer } from '@yuki/context';
import { createNullLogger, localDayKey, type Clock, type Config } from '@yuki/kernel';
import {
  createLogStore,
  createNaploRepository,
  createPersonRepository,
  createTraceStore,
  openDatabase,
  type Db,
} from '@yuki/memory';
import {
  buildExport,
  exportFileName,
  primaryModelOf,
  type QueryContext,
} from '@yuki/observability';

const gzipAsync = promisify(gzip);

/** The API's query context over a database opened by the CLI. */
export function queryContextFor(
  config: Config,
  db: Db,
  clock: Clock,
  hasTrace: (runId: string) => boolean,
): QueryContext {
  const persons = createPersonRepository(db, { clock });
  return {
    db,
    laneName: createLaneNamer({
      channelNames: new Map(
        config.discord.channels.flatMap((c) =>
          c.name !== undefined ? [[c.id, c.name] as const] : [],
        ),
      ),
      personName: (id) => persons.get(id)?.displayName,
    }),
    primaryModel: (role) => primaryModelOf(config, role),
    hasTrace,
    timezone: config.timezone,
  };
}

/** Options of `yukictl export`. */
export type ExportOptions = {
  from?: string;
  to?: string;
  traces: boolean;
  /** Output file; default `yuki-export-<from>_<to>.json.gz` in the current directory. */
  out?: string;
};

/**
 * `yukictl export`: the same document as `GET /api/v1/export`, from the same
 * code, read from the database directly (no API needed). Default: today.
 */
export async function exportCommand(
  config: Config,
  opts: ExportOptions,
  deps: { clock: Clock; cwd: string; out: (line: string) => void; err: (line: string) => void },
): Promise<number> {
  const from = opts.from ?? localDayKey(deps.clock.now(), config.timezone);
  const to = opts.to ?? from;
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  const logsFile = join(config.paths.data_dir, 'logs', 'logs.db');
  const logDb = existsSync(logsFile) ? openDatabase(logsFile) : undefined;
  try {
    const traces = createTraceStore({
      dir: join(config.paths.data_dir, 'traces'),
      retentionDays: config.debug.trace_retention_days,
      clock: deps.clock,
      logger: createNullLogger(),
    });
    const built = buildExport(
      {
        query: queryContextFor(config, db, deps.clock, (runId) => traces.exists(runId)),
        activityLog: createNaploRepository(db, { clock: deps.clock }),
        ...(logDb ? { logs: createLogStore(logDb, { clock: deps.clock }) } : {}),
        traces,
      },
      { from, to, traces: opts.traces },
      {
        maxDays: config.observability.api.export_max_days,
        maxBytes: config.observability.api.export_max_bytes,
      },
      deps.clock.now(),
    );
    if (!built.ok) {
      deps.err(`export refused: ${built.error.message}`);
      return built.error.code === 'bad_range' ? 2 : 1;
    }
    const file = opts.out ?? join(deps.cwd, exportFileName({ from, to }));
    // Private content: readable by the owner of the file only.
    await writeFile(file, await gzipAsync(Buffer.from(built.value, 'utf8')), { mode: 0o600 });
    deps.out(`wrote ${file} (${String(Buffer.byteLength(built.value))} bytes before compression)`);
    return 0;
  } finally {
    logDb?.close();
    db.close();
  }
}
