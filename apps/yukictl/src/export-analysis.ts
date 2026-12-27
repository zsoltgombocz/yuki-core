import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createNullLogger, localDayKey, type Clock, type Config } from '@yuki/kernel';
import { createTraceStore, openDatabase } from '@yuki/memory';
import { analysisBundleFileName, buildAnalysisBundle, bundleSettingsOf } from '@yuki/observability';
import { queryContextFor } from './export.js';

const gzipAsync = promisify(gzip);

/** Options of `yukictl export analysis`. */
export type AnalysisExportOptions = {
  from?: string;
  to?: string;
  /** Replace person ids, names and Discord ids with stable placeholders. */
  anonymize: boolean;
  /** Output file; default `yuki-analysis-<from>_<to>[-anon].json.gz`. Plain JSON when it ends with `.json`. */
  out?: string;
};

/**
 * `yukictl export analysis`: the same bundle as `GET /api/v1/export/analysis`, from the same
 * code, read from the database directly (no API needed). Default: today. Owner only: the
 * file is readable by its owner alone; share it outside only with `--anonymize`.
 */
export async function analysisExportCommand(
  config: Config,
  opts: AnalysisExportOptions,
  deps: {
    clock: Clock;
    cwd: string;
    out: (line: string) => void;
    err: (line: string) => void;
    /** The database file; defaults to `{data_dir}/yuki.db`. */
    dbFile?: string;
  },
): Promise<number> {
  const from = opts.from ?? localDayKey(deps.clock.now(), config.timezone);
  const to = opts.to ?? from;
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    const traces = createTraceStore({
      dir: join(config.paths.data_dir, 'traces'),
      retentionDays: config.debug.trace_retention_days,
      clock: deps.clock,
      logger: createNullLogger(),
    });
    const request = { from, to, anonymize: opts.anonymize };
    const built = buildAnalysisBundle(
      {
        query: queryContextFor(config, db, deps.clock, (runId) => traces.exists(runId)),
        traces,
        settings: bundleSettingsOf(config),
      },
      request,
      {
        maxDays: config.observability.api.export_max_days,
        maxBytes: config.observability.api.export_max_bytes,
      },
      deps.clock.now(),
    );
    if (!built.ok) {
      deps.err(`analysis export refused: ${built.error.message}`);
      return built.error.code === 'bad_range' ? 2 : 1;
    }
    const file = opts.out ?? join(deps.cwd, analysisBundleFileName(request));
    const text = Buffer.from(built.value, 'utf8');
    // Private content unless anonymized: readable by the owner of the file only.
    // `mode` applies only to a new file: an existing one is narrowed after writing.
    await writeFile(file, file.endsWith('.json') ? text : await gzipAsync(text), { mode: 0o600 });
    await chmod(file, 0o600);
    deps.out(`wrote ${file} (${String(text.byteLength)} bytes before compression)`);
    return 0;
  } finally {
    db.close();
  }
}
