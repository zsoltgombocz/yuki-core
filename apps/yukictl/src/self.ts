import { join } from 'node:path';
import type { Config } from '@yuki/kernel';
import { openDatabase } from '@yuki/memory';

/**
 * `yukictl self`: what Yuki has learned about herself (memory kind `self`,
 * kind `self`), newest first, with each entry's visibility. The activity log shows
 * only counts and ids; this is the owner's tool, so it shows the content.
 */
export function selfCommand(config: Config, out: (l: string) => void): number {
  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  try {
    const rows = db
      .prepare<
        [],
        { id: string; content: string; visibility_json: string; status: string; created_at: string }
      >(
        "SELECT id, content, visibility_json, status, created_at FROM memories WHERE kind = 'self' AND status IN ('open', 'done') ORDER BY created_at DESC LIMIT 200",
      )
      .all();
    if (rows.length === 0) out('nothing yet');
    for (const r of rows) {
      const vis = (JSON.parse(r.visibility_json) as { kind: string }).kind;
      out(`${r.id}  ${r.created_at.slice(0, 10)}  ${vis}  ${r.content.replace(/\s+/g, ' ')}`);
    }
    return 0;
  } finally {
    db.close();
  }
}
