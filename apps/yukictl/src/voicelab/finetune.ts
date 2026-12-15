import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { err, ok, type Result } from '@yuki/kernel';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { readKey, readRun, type Candidate } from './report.js';

/** File name of a run's rankings (next to `run.json`). */
export const RANKINGS_FILE = 'rankings.yaml';

/** The owner's verdict on one situation of a run. */
export const rankingSchema = z.strictObject({
  /** Report labels, best first. A label left out is excluded (neither chosen nor rejected). */
  order: z.array(z.string().regex(/^[A-Z]$/)).default([]),
  note: z.string().nullable().default(null),
  /** Replaces the text of the chosen reply (the best exportable candidate). */
  edit: z.string().min(1).nullable().default(null),
});
/** One situation's ranking. */
export type Ranking = z.infer<typeof rankingSchema>;

const rankingsSchema = z.record(z.string(), rankingSchema.nullable());

/** Why a rate or export step failed. */
export type FinetuneError = { code: 'finetune_input'; message: string };

const fail = (message: string): Result<never, FinetuneError> =>
  err({ code: 'finetune_input', message });

/**
 * Write the rankings template of a run (`rankings.yaml`): one entry per
 * situation with its labels, to fill in by hand from the blind report. An
 * existing file is never overwritten.
 */
export function writeRankingsTemplate(
  runDir: string,
): Result<{ path: string; created: boolean }, FinetuneError> {
  const path = join(runDir, RANKINGS_FILE);
  if (existsSync(path)) return ok({ path, created: false });
  if (!existsSync(join(runDir, 'key.json')))
    return fail(`no key.json in ${runDir}: write the report first (yukictl voicelab report <run>)`);
  const run = readRun(runDir);
  const key = readKey(runDir);
  const lines = [
    '# Voicelab rankings. Fill in from the blind report (report.html / report.md).',
    '# order: labels best first; a label left out is excluded from training data.',
    '# note:  optional, why.',
    '# edit:  optional, your corrected reply; it replaces the chosen (best exportable) reply.',
    '# Then: yukictl voicelab export <run>',
    '',
  ];
  for (const s of run.situations) {
    const labels = Object.keys(key.labels[s.id] ?? {}).sort();
    lines.push(
      `# ${s.turn.replace(/\s+/g, ' ').slice(0, 100)}`,
      `${s.id}:`,
      `  order: []   # labels: ${labels.join(', ')}`,
      '  note: null',
      '  edit: null',
      '',
    );
  }
  writeFileSync(path, lines.join('\n'));
  return ok({ path, created: true });
}

/** A chat message in training data: plain text only. */
export type TrainingMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** What an export wrote. */
export type ExportResult = {
  dir: string;
  sft: number;
  dpo: number;
  /** Candidates left out because their model is not in `finetune.export_models`. */
  skippedModels: Record<string, number>;
  /** Situations without a usable ranking. */
  unranked: string[];
};

const requestSchema = z.object({ messages: z.array(z.unknown()) });

/** Flatten a stored request message to plain text (cache markers and part lists dropped). */
function toTrainingMessage(raw: unknown): TrainingMessage | undefined {
  const m = z
    .object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.union([
        z.string(),
        z.array(z.object({ type: z.string(), text: z.string().optional() })),
        z.null(),
      ]),
    })
    .safeParse(raw);
  if (!m.success) return undefined;
  const c = m.data.content;
  const content =
    typeof c === 'string'
      ? c
      : (c ?? [])
          .map((p) => p.text ?? '')
          .filter((s) => s !== '')
          .join('\n\n');
  return { role: m.data.role, content };
}

/**
 * Export a ranked run as training data under `outRoot/<run>/`:
 * `sft.jsonl` (prompt messages + the chosen reply) and `dpo.jsonl` (prompt,
 * chosen, rejected), plus `manifest.json` with each line's provenance.
 *
 * Only candidates whose model is in `allowedModels` are used, as chosen or as
 * rejected; everything else (comparison models such as Sonnet) is skipped. A
 * DPO pair needs the same prompt on both sides, so rejected replies come from
 * candidates whose request was identical to the chosen one's. An `edit`
 * replaces the chosen text, and the original reply then counts as rejected.
 */
export function exportTrainingData(
  runDir: string,
  outRoot: string,
  allowedModels: readonly string[],
): Result<ExportResult, FinetuneError> {
  const rankingsPath = join(runDir, RANKINGS_FILE);
  if (!existsSync(rankingsPath))
    return fail(`no ${RANKINGS_FILE} in ${runDir}: run yukictl voicelab rate <run> first`);
  let rankings: z.infer<typeof rankingsSchema>;
  try {
    const parsed = rankingsSchema.safeParse(parseYaml(readFileSync(rankingsPath, 'utf8')) ?? {});
    if (!parsed.success)
      return fail(
        `${rankingsPath}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    rankings = parsed.data;
  } catch (e) {
    return fail(`${rankingsPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const run = readRun(runDir);
  const key = readKey(runDir);
  const allowed = new Set(allowedModels);
  const variantModel = new Map(run.variants.map((v) => [v.id, v.model]));

  const prompts = new Map<string, { messages: TrainingMessage[]; json: string }>();
  const promptOf = (situation: string, variant: string) => {
    const id = `${situation}__${variant}`;
    const known = prompts.get(id);
    if (known) return known;
    const file = join(runDir, 'requests', `${id}.json`);
    if (!existsSync(file)) return undefined;
    const req = requestSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    const messages = req.messages
      .map(toTrainingMessage)
      .filter((m): m is TrainingMessage => m !== undefined);
    const entry = { messages, json: JSON.stringify(messages) };
    prompts.set(id, entry);
    return entry;
  };

  const sft: string[] = [];
  const dpo: string[] = [];
  const manifest: {
    file: 'sft' | 'dpo';
    line: number;
    situation: string;
    chosen: Candidate & { model: string; edited: boolean };
    rejected?: Candidate & { model: string; original?: boolean };
    note: string | null;
  }[] = [];
  const skippedModels: Record<string, number> = {};
  const unranked: string[] = [];

  for (const s of run.situations) {
    const ranking = rankings[s.id];
    const labels = key.labels[s.id];
    if (!ranking || ranking.order.length === 0 || !labels) {
      unranked.push(s.id);
      continue;
    }
    const unknown = ranking.order.filter((l) => labels[l] === undefined);
    if (unknown.length > 0)
      return fail(
        `${s.id}: unknown label(s) ${unknown.join(', ')} (labels: ${Object.keys(labels).sort().join(', ')})`,
      );
    if (new Set(ranking.order).size !== ranking.order.length)
      return fail(`${s.id}: a label appears twice in order`);

    // Ranked, successful, exportable candidates, best first.
    const ranked = ranking.order.flatMap((label) => {
      const c = labels[label];
      if (!c) return [];
      const o = run.outputs.find(
        (x) => x.situation === s.id && x.variant === c.variant && x.sample === c.sample,
      );
      if (o?.error !== null || o.reply === '') return [];
      const model = variantModel.get(c.variant) ?? o.model;
      if (!allowed.has(model) || !allowed.has(o.model)) {
        skippedModels[model] = (skippedModels[model] ?? 0) + 1;
        return [];
      }
      const prompt = promptOf(s.id, c.variant);
      return prompt ? [{ c, model, reply: o.reply, prompt }] : [];
    });
    const best = ranked[0];
    if (!best) {
      unranked.push(s.id);
      continue;
    }
    const chosenText = ranking.edit ?? best.reply;
    const edited = ranking.edit !== null && ranking.edit !== best.reply;
    const chosenMeta = { ...best.c, model: best.model, edited };
    sft.push(
      JSON.stringify({
        messages: [...best.prompt.messages, { role: 'assistant', content: chosenText }],
      }),
    );
    manifest.push({
      file: 'sft',
      line: sft.length,
      situation: s.id,
      chosen: chosenMeta,
      note: ranking.note,
    });

    const rejected = [
      ...(edited ? [{ ...best, original: true }] : []),
      ...ranked.slice(1).map((r) => ({ ...r, original: false })),
    ].filter((r) => r.prompt.json === best.prompt.json);
    for (const r of rejected) {
      dpo.push(
        JSON.stringify({
          prompt: best.prompt.messages,
          chosen: [{ role: 'assistant', content: chosenText }],
          rejected: [{ role: 'assistant', content: r.reply }],
        }),
      );
      manifest.push({
        file: 'dpo',
        line: dpo.length,
        situation: s.id,
        chosen: chosenMeta,
        rejected: { ...r.c, model: r.model, ...(r.original ? { original: true } : {}) },
        note: ranking.note,
      });
    }
  }

  const dir = join(outRoot, basename(runDir));
  mkdirSync(dir, { recursive: true });
  const jsonl = (lines: string[]): string => (lines.length > 0 ? `${lines.join('\n')}\n` : '');
  writeFileSync(join(dir, 'sft.jsonl'), jsonl(sft));
  writeFileSync(join(dir, 'dpo.jsonl'), jsonl(dpo));
  writeFileSync(
    join(dir, 'manifest.json'),
    `${JSON.stringify({ run: run.createdAt, allowedModels: [...allowed], skippedModels, unranked, lines: manifest }, null, 2)}\n`,
  );
  return ok({ dir, sft: sft.length, dpo: dpo.length, skippedModels, unranked });
}
