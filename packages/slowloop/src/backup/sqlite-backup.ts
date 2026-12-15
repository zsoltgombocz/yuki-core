import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '@yuki/memory';

const NAME = /^yuki-(\d{4}-\d{2}-\d{2})\.db$/;

/**
 * SQLite online backup to `{dir}/yuki-YYYY-MM-DD.db`, then keep
 * only the newest `keep` daily files. Returns the path written.
 */
export async function backupDatabase(
  db: Db,
  opts: { dir: string; day: string; keep: number },
): Promise<{ path: string; removed: string[] }> {
  mkdirSync(opts.dir, { recursive: true });
  const path = join(opts.dir, `yuki-${opts.day}.db`);
  rmSync(path, { force: true });
  await db.backup(path);
  const files = readdirSync(opts.dir)
    .filter((f) => NAME.test(f))
    .sort()
    .reverse();
  const removed: string[] = [];
  for (const f of files.slice(opts.keep)) {
    rmSync(join(opts.dir, f), { force: true });
    removed.push(f);
  }
  return { path, removed };
}
