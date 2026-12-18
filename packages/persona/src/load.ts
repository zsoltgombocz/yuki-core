import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, type AppError, type Result } from '@yuki/kernel';
import { DEFAULT_PERSONA_NAME } from './style-examples.js';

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
export type PersonaError = AppError<
  'persona_missing' | 'persona_empty' | 'persona_too_large' | 'persona_not_utf8'
>;

/** An optional persona file that was left out instead of stopping the daemon. */
export type PersonaSkip = {
  /** The file name, e.g. `appearance.md`. */
  file: string;
  /** Why: a short code for the activity log (`no_name`: `character.md` has no usable title). */
  reason: 'unreadable' | 'not_utf8' | 'too_long' | 'no_name';
  /** For people: what is wrong and what the limit is. */
  message: string;
};

/** The loaded persona, with its name and the optional files that were skipped. */
export type LoadedPersona = PersonaFiles & {
  /** The title of `character.md`, else {@link DEFAULT_PERSONA_NAME} (listed in `skipped`). */
  name: string;
  skipped: PersonaSkip[];
};

/** Longest name a `character.md` title may give. */
export const PERSONA_NAME_MAX_CHARS = 40;

/**
 * The persona's name: the first `# ` heading of `character.md` (`# Yuki` →
 * `Yuki`, `# Hana — character` → `Hana`), undefined when there is none or it is longer than
 * {@link PERSONA_NAME_MAX_CHARS}. Prompts, speaker labels and the web use it.
 */
export function personaName(character: string): string | undefined {
  for (const line of normalizePersonaText(character).split('\n')) {
    const m = /^#\s+(.+)$/.exec(line);
    if (!m) continue;
    // "# Hana — character" names Hana: a dash with spaces around it ends the name.
    const name = ((m[1] ?? '').replace(/\s+#*\s*$/, '').split(/\s[—–-]\s/)[0] ?? '').trim();
    return name !== '' && name.length <= PERSONA_NAME_MAX_CHARS ? name : undefined;
  }
  return undefined;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Read the persona files. The text is normalized (line endings, trailing
 * space) so the core layer stays byte-stable for prompt caching.
 *
 * A required file (`character.md`, `rules.md`, `style-examples.md`) that is
 * missing or empty is an error: there is no Yuki without it. An optional file
 * (`lore.md`, `voice.md`, `appearance.md`) degrades instead: when it cannot be
 * read, is not UTF-8, or (`appearance.md`) is too long, it counts as absent and
 * is listed in `skipped`, so the daemon keeps running without it and raises an
 * alert. `yukictl persona check` and web edits refuse a skipped file.
 */
export function loadPersona(dir: string): Result<LoadedPersona, PersonaError> {
  const out: Partial<PersonaFiles> = {};
  const skipped: PersonaSkip[] = [];
  for (const [key, file] of Object.entries(PERSONA_FILES) as [keyof PersonaFiles, string][]) {
    const optional = OPTIONAL_FILES.has(key);
    let buf: Buffer;
    try {
      buf = readFileSync(join(dir, file));
    } catch (e) {
      if (optional) {
        out[key] = '';
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
          skipped.push({ file, reason: 'unreadable', message: `${file} cannot be read` });
        continue;
      }
      return err({ code: 'persona_missing', message: `persona file missing: ${join(dir, file)}` });
    }
    let text: string;
    try {
      text = utf8.decode(buf);
    } catch {
      if (!optional) text = buf.toString('utf8');
      else {
        out[key] = '';
        skipped.push({ file, reason: 'not_utf8', message: `${file} is not UTF-8 text` });
        continue;
      }
    }
    const normalized = normalizePersonaText(text);
    if (normalized === '' && !optional)
      return err({ code: 'persona_empty', message: `persona file is empty: ${file}` });
    if (key === 'appearance' && normalized.length > APPEARANCE_MAX_CHARS) {
      out[key] = '';
      skipped.push({
        file,
        reason: 'too_long',
        message: `${file} is too long (${String(normalized.length)} characters, at most ${String(APPEARANCE_MAX_CHARS)})`,
      });
      continue;
    }
    out[key] = normalized;
  }
  const files = out as PersonaFiles;
  const name = personaName(files.character);
  if (name === undefined)
    skipped.push({
      file: PERSONA_FILES.character,
      reason: 'no_name',
      message: `${PERSONA_FILES.character} needs a title with the persona's name as its first heading ("# Name", at most ${String(PERSONA_NAME_MAX_CHARS)} characters); ${DEFAULT_PERSONA_NAME} is used until then`,
    });
  return ok({ ...files, name: name ?? DEFAULT_PERSONA_NAME, skipped });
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

/**
 * Read `appearance.md` of a persona directory now (not at startup), normalized
 * like every persona file: `''` when it is missing or empty, an error when it is
 * too long or not UTF-8. The `my_appearance` tool uses it, so an edit in the web editor is seen on the next call.
 */
export function readAppearance(dir: string): Result<string, PersonaError> {
  let buf: Buffer;
  try {
    buf = readFileSync(join(dir, PERSONA_FILES.appearance));
  } catch {
    return ok('');
  }
  let text: string;
  try {
    text = utf8.decode(buf);
  } catch {
    return err({
      code: 'persona_not_utf8',
      message: `${PERSONA_FILES.appearance} is not UTF-8 text`,
    });
  }
  const normalized = normalizePersonaText(text);
  if (normalized.length > APPEARANCE_MAX_CHARS)
    return err({
      code: 'persona_too_large',
      message: `${PERSONA_FILES.appearance} is longer than ${String(APPEARANCE_MAX_CHARS)} characters`,
    });
  return ok(normalized);
}
