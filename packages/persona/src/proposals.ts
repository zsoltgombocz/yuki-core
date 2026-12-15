import { z } from 'zod';
import { err, ok, type AppError, type Result } from '@yuki/kernel';

/** Persona files Yuki may propose changes to, by target name. */
export const PERSONA_TARGETS = {
  character: 'character.md',
  lore: 'lore.md',
  rules: 'rules.md',
  'style-examples': 'style-examples.md',
  voice: 'voice.md',
} as const;

/** A persona file target of a proposal. */
export type PersonaTarget = keyof typeof PERSONA_TARGETS;

/** The target names, for zod enums. */
export const PERSONA_TARGET_NAMES = Object.keys(PERSONA_TARGETS) as [
  PersonaTarget,
  ...PersonaTarget[],
];

/**
 * One exact edit: `find` must occur exactly once and is replaced by
 * `replace`; an empty `find` appends `replace` as a new paragraph at the end.
 */
export const personaEditSchema = z.strictObject({
  find: z.string().max(4000),
  replace: z.string().max(4000),
});

/** One edit of a proposal. */
export type PersonaEdit = z.infer<typeof personaEditSchema>;

/** What a stored proposal's `diff` column holds for structured proposals. */
export const proposalBodySchema = z.strictObject({
  edits: z.array(personaEditSchema).min(1).max(20),
});

/** Why a proposal cannot be applied. */
export type ProposalApplyError = AppError<'edit_not_found' | 'edit_ambiguous' | 'not_structured'>;

/** Parse a stored proposal body; free-text proposals from before 2026-12-13 are `not_structured`. */
export function parseProposalBody(diff: string): Result<PersonaEdit[], ProposalApplyError> {
  let raw: unknown;
  try {
    raw = JSON.parse(diff);
  } catch {
    return err({
      code: 'not_structured',
      message: 'this proposal is free text: edit the file by hand',
    });
  }
  const parsed = proposalBodySchema.safeParse(raw);
  if (!parsed.success)
    return err({
      code: 'not_structured',
      message: 'this proposal is not a list of edits: edit the file by hand',
    });
  return ok(parsed.data.edits);
}

/**
 * Apply edits to a persona file's text, in order. Pure: nothing
 * is written. Fails when a `find` text is missing or occurs more than once,
 * so a proposal made against an older version never lands in the wrong place.
 */
export function applyPersonaEdits(
  content: string,
  edits: readonly PersonaEdit[],
): Result<string, ProposalApplyError> {
  let text = content;
  for (const e of edits) {
    if (e.find === '') {
      text = `${text.replace(/\s+$/, '')}\n\n${e.replace.trim()}\n`;
      continue;
    }
    const first = text.indexOf(e.find);
    if (first < 0)
      return err({
        code: 'edit_not_found',
        message: `text not found in the file: "${e.find.slice(0, 80)}"`,
      });
    if (text.includes(e.find, first + 1))
      return err({
        code: 'edit_ambiguous',
        message: `text occurs more than once: "${e.find.slice(0, 80)}"`,
      });
    text = text.slice(0, first) + e.replace + text.slice(first + e.find.length);
  }
  return ok(text);
}
