import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  err,
  MOOD_MODES,
  ok,
  providerRoutingSchema,
  REASONING_EFFORTS,
  type Result,
} from '@yuki/kernel';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM');

/**
 * One prior turn of a situation's history: exactly one of `user` / `yuki`.
 * `as` names another speaker of a public conversation (default: the turn's speaker).
 * A `yuki` item answers the user message before it, unless `outreach` marks it as
 * one she wrote first; `at` places either at a time of day.
 */
const historyItem = z.union([
  z.strictObject({
    user: z.string().min(1),
    as: z
      .string()
      .regex(/^[^\s:]{1,32}$/)
      .optional(),
    /** When it was sent (HH:MM, today); default: shortly before the turn. */
    at: hhmm.optional(),
  }),
  z.strictObject({
    yuki: z.string().min(1),
    /** A message she wrote first (an outreach), not a reply to the message before it. */
    outreach: z.boolean().optional(),
    /** When it was sent (HH:MM, today); default: shortly before the turn. */
    at: hhmm.optional(),
  }),
]);

/**
 * A tool the reply must call (tool situations). The situation is
 * sent with the real tool definitions and scored automatically.
 */
export const expectToolSchema = z.strictObject({
  /** The tool that must be called. */
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  /** Argument → case-insensitive regex its string value must match. */
  args: z
    .record(
      z.string(),
      z
        .string()
        .min(1)
        .refine((re) => {
          try {
            new RegExp(re, 'i');
            return true;
          } catch {
            return false;
          }
        }, 'must be a valid regular expression'),
    )
    .default({}),
  /** For a time argument `at`: the local time (HH:MM, config timezone) it must name. */
  at_local: hhmm.optional(),
});
/** The tool a situation expects. */
export type ExpectTool = z.infer<typeof expectToolSchema>;

/** One voicelab situation (`apps/yukictl/voicelab/*.yaml`). */
export const situationSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  /** `dm`: the owner's DM; `public`: a public channel. */
  front: z.enum(['dm', 'public']),
  /** A persona mode overlay for this situation (`mode-<name>.md` in the persona directory). */
  persona_mode: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,30}$/)
    .optional(),
  /** Yuki's own day lines (`HH:MM text`), stored as today logs. */
  today: z.array(z.string().min(1)).default([]),
  /** Facts about the speaker. */
  person_facts: z.array(z.string().min(1)).default([]),
  /** Her page about the speaker (stored in the turn's compartment), as she would have written it. */
  person_page: z.string().min(1).optional(),
  /**
   * What is going on in the speaker's life; `ends_at` (`HH:MM` on the turn's day) makes a
   * thread a time-bound activity (running before that time, ended after it).
   */
  threads: z
    .array(z.strictObject({ text: z.string().min(1), ends_at: hhmm.optional() }))
    .default([]),
  history: z.array(historyItem).default([]),
  /**
   * The message to answer. `Name: text` makes Name the speaker (public
   * fronts); `[proactive: reason]` is a self-initiated turn.
   */
  turn: z.string().min(1),
  /** What a good reply does (shown in the report, never sent to the model). */
  look_for: z.string().min(1),
  /** Local time of the turn; default: one hour after the last `today` line, else 15:00. */
  time: hhmm.optional(),
  /** Local day of the turn (a replayed conversation); default: the day of the run. */
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** What she actually said (a replayed conversation): shown next to the candidates, never sent. */
  reference: z.string().optional(),
  /** Set: the turn needs a tool; tools are offered and the reply is scored pass / fail. */
  expect_tool: expectToolSchema.optional(),
  /**
   * For a `[proactive: …]` turn: the outreach kind code picked, with its
   * thread or share item.
   */
  /**
   * The closing verdict the turn is built with, and what the live run's closing
   * classifier is checked against. Absent: not leaving.
   */
  closing: z
    .strictObject({ leaving: z.boolean(), activity: z.string().min(1).optional() })
    .optional(),
  outreach: z
    .strictObject({
      kind: z.enum(['follow_up', 'check_in', 'ask_opinion', 'share', 'deliver', 'ask']),
      thread: z.string().min(1).optional(),
      share: z.strictObject({ item: z.string().min(1), why: z.string().min(1) }).optional(),
      /** deliver: the finished work she hands over. */
      deliver: z.strictObject({ title: z.string().min(1), body: z.string() }).optional(),
      /** ask: the question and why she asks. */
      ask: z.strictObject({ question: z.string().min(1), why: z.string() }).optional(),
    })
    .optional(),
});
/** A voicelab situation. */
export type Situation = z.infer<typeof situationSchema>;

/** One variant (`apps/yukictl/voicelab/variants.yaml`). */
export const variantSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  model: z.string().regex(/^[a-z0-9-]+\/[a-zA-Z0-9._:-]+$/),
  /** Persona directory; default: `paths.persona_dir` of the config. */
  persona_dir: z.string().min(1).optional(),
  inner_state: z.boolean(),
  dynamic_examples: z.boolean(),
  temperature: z.number().min(0).max(2),
  /** Reasoning effort for this variant; default: the config's chat effort (raised by the model's capability). */
  reasoning: z.enum(REASONING_EFFORTS).optional(),
  /** Further sampling; default: the model's `sampling` entry, then the chat role's. */
  top_p: z.number().gt(0).max(1).optional(),
  min_p: z.number().min(0).max(1).optional(),
  repetition_penalty: z.number().gt(0).max(2).optional(),
  /** Mood mode; default: the model's `mood_mode` in the config, else `inline`. */
  mood_mode: z.enum(MOOD_MODES).optional(),
  /** OpenRouter provider routing; default: the model's `provider` entry in the config. */
  provider: providerRoutingSchema.optional(),
});
/** A voicelab variant. */
export type Variant = z.infer<typeof variantSchema>;

/** Why voicelab input could not be loaded. */
export type SpecError = { code: 'voicelab_input'; message: string };

function readYaml<T>(file: string, schema: z.ZodType<T>): Result<T, SpecError> {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(file, 'utf8'));
  } catch (e) {
    return err({
      code: 'voicelab_input',
      message: `${file}: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
  const r = schema.safeParse(raw);
  if (!r.success)
    return err({
      code: 'voicelab_input',
      message: `${file}: ${r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
    });
  return ok(r.data);
}

/** Load the variants file; ids must be unique. */
export function loadVariants(file: string): Result<Variant[], SpecError> {
  const r = readYaml(file, z.array(variantSchema).min(1));
  if (!r.ok) return r;
  const ids = r.value.map((v) => v.id);
  if (new Set(ids).size !== ids.length)
    return err({ code: 'voicelab_input', message: `${file}: variant ids must be unique` });
  return r;
}

/** Load every situation file in `dir` (all `*.yaml` but `variants.yaml`); ids must be unique. */
export function loadSituations(dir: string): Result<Situation[], SpecError> {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.yaml') && basename(f) !== 'variants.yaml')
    .sort();
  const out: Situation[] = [];
  for (const f of files) {
    const r = readYaml(join(dir, f), z.array(situationSchema));
    if (!r.ok) return r;
    out.push(...r.value);
  }
  const ids = out.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup !== undefined)
    return err({ code: 'voicelab_input', message: `duplicate situation id: ${dup}` });
  if (out.length === 0) return err({ code: 'voicelab_input', message: `no situations in ${dir}` });
  return ok(out);
}
