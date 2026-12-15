import type { z } from 'zod';

/**
 * Parse and validate a JSON column. A row that fails validation means the
 * database is corrupt or was written by a bug, so this throws.
 */
export function parseJsonColumn<S extends z.ZodType>(
  schema: S,
  text: string,
  where: string,
): z.infer<S> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`corrupt JSON in ${where}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`invalid JSON in ${where}: ${parsed.error.message}`);
  return parsed.data;
}
