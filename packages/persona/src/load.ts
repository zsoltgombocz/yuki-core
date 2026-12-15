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
};

/** File names inside the persona directory. */
export const PERSONA_FILES = {
  character: 'character.md',
  rules: 'rules.md',
  styleExamples: 'style-examples.md',
  lore: 'lore.md',
  voice: 'voice.md',
} as const;

/** Files that may be missing. */
const OPTIONAL_FILES: ReadonlySet<keyof PersonaFiles> = new Set(['lore', 'voice']);

/** Why the persona could not be loaded. */
export type PersonaError = AppError<'persona_missing' | 'persona_empty'>;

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
    out[key] = normalized;
  }
  return ok(out as PersonaFiles);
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
