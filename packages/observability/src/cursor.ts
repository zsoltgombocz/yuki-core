import { z } from 'zod';

/** Opaque cursors: base64url JSON of a keyset position. */
export function encodeCursor(v: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
}

/** Decode a cursor; undefined when malformed. */
export function decodeCursor<T extends z.ZodType>(
  cursor: string,
  schema: T,
): z.infer<T> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export const timeCursorSchema = z.strictObject({ t: z.string(), r: z.number().int() });
export const idCursorSchema = z.strictObject({ i: z.number().int() });
export const offsetCursorSchema = z.strictObject({ o: z.number().int().min(0) });
