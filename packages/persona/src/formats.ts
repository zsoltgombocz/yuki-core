import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';

/** File name of the video format templates inside the persona directory (owner-only). */
export const FORMATS_FILE = 'formats.yaml';

const formatSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(600),
  /** The structure it usually takes, e.g. hook → body → turn → ending. */
  structure: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  /** Typical length in seconds. */
  seconds: z.number().int().positive().max(600).optional(),
  do: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  dont: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
});

/** Schema of `persona/formats.yaml`. */
export const formatsFileSchema = z.strictObject({
  formats: z.array(formatSchema).min(1).max(20),
  /** A hint, never enforced: format name → share (0–1) of productions. */
  target_mix: z.record(z.string().max(80), z.number().min(0).max(1)).optional(),
});

/** One video format. */
export type VideoFormat = z.infer<typeof formatSchema>;
/** The format templates. */
export type VideoFormats = z.infer<typeof formatsFileSchema>;

/** Why the formats could not be loaded. */
export type FormatsError = AppError<'formats_invalid'>;

/**
 * Read `formats.yaml` from the persona directory. `undefined` when the file
 * does not exist (productions then choose a free form); an error when it
 * exists but is invalid (duplicate names, a target mix naming no format).
 */
export function loadFormats(dir: string): Result<VideoFormats | undefined, FormatsError> {
  const path = join(dir, FORMATS_FILE);
  if (!existsSync(path)) return ok(undefined);
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
    return err({
      code: 'formats_invalid',
      message: `${FORMATS_FILE}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = formatsFileSchema.safeParse(raw);
  if (!r.success)
    return err({
      code: 'formats_invalid',
      message: `${FORMATS_FILE}: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    });
  const names = r.data.formats.map((f) => f.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined)
    return err({ code: 'formats_invalid', message: `${FORMATS_FILE}: format "${dup}" is listed twice` });
  const unknown = Object.keys(r.data.target_mix ?? {}).find((k) => !names.includes(k));
  if (unknown !== undefined)
    return err({
      code: 'formats_invalid',
      message: `${FORMATS_FILE}: target_mix names "${unknown}", which is not a format`,
    });
  return ok(r.data);
}

/** The formats as plain lines for a prompt. */
export function describeFormats(f: VideoFormats): string {
  return f.formats
    .map((x) =>
      [
        `- ${x.name}: ${x.description}`,
        x.structure.length > 0 ? `  structure: ${x.structure.join(' → ')}` : '',
        x.seconds !== undefined ? `  typical length: ${String(x.seconds)} s` : '',
        x.do.length > 0 ? `  do: ${x.do.join('; ')}` : '',
        x.dont.length > 0 ? `  don't: ${x.dont.join('; ')}` : '',
      ]
        .filter((l) => l !== '')
        .join('\n'),
    )
    .join('\n');
}
