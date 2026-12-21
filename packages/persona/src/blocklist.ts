import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';

/**
 * File name of the content blocklist inside the persona directory (owner-only,
 * edited like the other persona files; never part of a prompt).
 */
export const BLOCKLIST_FILE = 'blocklist.yaml';

/** Schema of `persona/blocklist.yaml`: category → terms (`word*` matches word starts). */
export const blocklistFileSchema = z.record(
  z.string().regex(/^[a-z0-9_-]{1,40}$/, 'a category is lower-case letters, digits, - or _'),
  z.array(z.string().trim().min(1).max(80)).max(5000),
);

/** One category of the blocklist with its terms. */
export type BlocklistCategory = { category: string; terms: string[] };

/** Why the blocklist could not be loaded. */
export type BlocklistError = AppError<'blocklist_invalid'>;

/**
 * Read `blocklist.yaml` from the persona directory: `undefined` when there is
 * none (the blocklist then blocks nothing), an error when it is not valid.
 */
export function loadBlocklistFile(dir: string): Result<BlocklistCategory[] | undefined, BlocklistError> {
  const path = join(dir, BLOCKLIST_FILE);
  if (!existsSync(path)) return ok(undefined);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return err({
      code: 'blocklist_invalid',
      message: `${BLOCKLIST_FILE}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = blocklistFileSchema.safeParse(raw ?? {});
  if (!r.success)
    return err({
      code: 'blocklist_invalid',
      message: `${BLOCKLIST_FILE}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    });
  return ok(Object.entries(r.data).map(([category, terms]) => ({ category, terms })));
}
