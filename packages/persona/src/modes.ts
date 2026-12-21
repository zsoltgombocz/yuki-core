import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizePersonaText } from './load.js';

/** A mode name: lower-case letters, digits, `-` or `_`. */
export const PERSONA_MODE_NAME = /^[a-z][a-z0-9_-]{0,30}$/;

/** One persona mode overlay (`mode-<name>.md`, optional `mode-<name>.examples.md`). */
export type PersonaMode = {
  /** Added to the core after the character, so its register wins where they differ. */
  overlay: string;
  /** Replaces `style-examples.md` in this mode; `''` when there is none. */
  examples: string;
};

/** The modes found in the persona directory, by name. */
export type PersonaModes = Readonly<Record<string, PersonaMode>>;

/**
 * Read the mode overlays: top-level `mode-<name>.md` files (top level, so the
 * web persona editor edits them like the other persona files), each with an
 * optional `mode-<name>.examples.md`. Unreadable or empty files are left out.
 */
export function loadPersonaModes(dir: string): PersonaModes {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return {};
  }
  const read = (file: string): string => {
    try {
      return normalizePersonaText(readFileSync(join(dir, file), 'utf8'));
    } catch {
      return '';
    }
  };
  const out: Record<string, PersonaMode> = {};
  for (const file of names) {
    const m = /^mode-(.+)\.md$/.exec(file);
    const name = m?.[1];
    if (name === undefined || name.endsWith('.examples') || !PERSONA_MODE_NAME.test(name)) continue;
    const overlay = read(file);
    if (overlay === '') continue;
    out[name] = { overlay, examples: names.includes(`mode-${name}.examples.md`) ? read(`mode-${name}.examples.md`) : '' };
  }
  return out;
}
