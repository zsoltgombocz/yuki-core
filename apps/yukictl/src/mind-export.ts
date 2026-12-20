import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { localDayKey, type Clock, type Config } from '@yuki/kernel';
import { openDatabase } from '@yuki/memory';
import { buildMindExport, mindExportFileName } from '@yuki/observability';
import { queryContextFor } from './export.js';

const gzipAsync = promisify(gzip);

/** Options of `yukictl mind export`. */
export type MindExportOptions = {
  from?: string;
  to?: string;
  /** Output file; default `yuki-mind-<from>_<to>.json.gz` in the current directory. Plain JSON when it ends with `.json`. */
  out?: string;
};

/**
 * `yukictl mind export`: the same document as `GET /api/v1/mind/export`, from
 * the same code, read from the database directly (no API needed). Default: today.
 */
export async function mindExportCommand(
  config: Config,
  opts: MindExportOptions,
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
    const built = buildMindExport(
      {
        query: queryContextFor(config, db, deps.clock, () => false),
        innerLifeCapUsd: config.llm.budget.daily_usd * config.llm.budget.inner_life_share,
      },
      { from, to },
      {
        maxDays: config.observability.api.export_max_days,
        maxBytes: config.observability.api.export_max_bytes,
      },
      deps.clock.now(),
    );
    if (!built.ok) {
      deps.err(`mind export refused: ${built.error.message}`);
      return built.error.code === 'bad_range' ? 2 : 1;
    }
    const file = opts.out ?? join(deps.cwd, mindExportFileName({ from, to }));
    const text = Buffer.from(built.value, 'utf8');
    // Private content: readable by the owner of the file only.
    await writeFile(file, file.endsWith('.json') ? text : await gzipAsync(text), { mode: 0o600 });
    deps.out(`wrote ${file} (${String(text.byteLength)} bytes before compression)`);
    return 0;
  } finally {
    db.close();
  }
}
