import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type AppError, type Result } from '@yuki/kernel';

/** The owner-authored persona files. */
export type PersonaFiles = {
  character: string;
  rules: string;
  styleExamples: string;
  /** Established facts about Yuki (`lore.md`); optional, `''` when absent. */
  lore: string;
  /** The voice reminder of the inner state block (`voice.md`); optional, `''` when absent. */
  voice: string;
  /**
   * How Yuki looks (`appearance.md`); optional, `''` when absent. Never part of the
   * prompt: the prompt only says it exists, and `my_appearance` reads the file when asked.
   */
  appearance: string;
};

/** File names inside the persona directory. */
export const PERSONA_FILES = {
  character: 'character.md',
  rules: 'rules.md',
  styleExamples: 'style-examples.md',
  lore: 'lore.md',
  voice: 'voice.md',
  appearance: 'appearance.md',
} as const;

/** Files that may be missing. */
const OPTIONAL_FILES: ReadonlySet<keyof PersonaFiles> = new Set(['lore', 'voice', 'appearance']);

/**
 * Longest `appearance.md` accepted, in characters after normalizing: the whole
 * file is one tool result, so it must fit in it.
 */
export const APPEARANCE_MAX_CHARS = 12_000;

/** Why the persona could not be loaded. */
export type PersonaError = AppError<'persona_missing' | 'persona_empty' | 'persona_too_large'>;

/**
 * Read the persona files. The text is normalized (line endings, trailing
 * space) so the core layer stays byte-stable for prompt caching.
 */
export function loadPersona(dir: string): Result<PersonaFiles, PersonaError> {
  const out: Partial<PersonaFiles> = {};
  for (const [key, file] of Object.entries(PERSONA_FILES) as [keyof PersonaFiles, string][]) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch {
      if (OPTIONAL_FILES.has(key)) {
        out[key] = '';
        continue;
      }
      return err({ code: 'persona_missing', message: `persona file missing: ${join(dir, file)}` });
    }
    const normalized = normalizePersonaText(text);
    if (normalized === '' && !OPTIONAL_FILES.has(key))
      return err({ code: 'persona_empty', message: `persona file is empty: ${file}` });
    if (key === 'appearance' && normalized.length > APPEARANCE_MAX_CHARS)
      return err({
        code: 'persona_too_large',
        message: `persona file is too long: ${file} (${String(normalized.length)} characters, at most ${String(APPEARANCE_MAX_CHARS)})`,
      });
    out[key] = normalized;
  }
  return ok(out as PersonaFiles);
}

/**
 * Read `appearance.md` of a persona directory now (not at startup), normalized
 * like every persona file: `''` when it is missing or empty. The `my_appearance`
 * tool uses it, so an edit in the web editor is seen on the next call.
 */
export function readAppearance(dir: string): Result<string, PersonaError> {
  let text: string;
  try {
    text = readFileSync(join(dir, PERSONA_FILES.appearance), 'utf8');
  } catch {
    return ok('');
  }
  const normalized = normalizePersonaText(text);
  if (normalized.length > APPEARANCE_MAX_CHARS)
    return err({
      code: 'persona_too_large',
      message: `${PERSONA_FILES.appearance} is longer than ${String(APPEARANCE_MAX_CHARS)} characters`,
    });
  return ok(normalized);
}

/** Normalize line endings, strip HTML comments and trailing whitespace. */
export function normalizePersonaText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim();
}
