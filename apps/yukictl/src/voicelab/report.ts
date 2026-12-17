import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { situationSchema, variantSchema } from './spec.js';
import type { VoicelabRun } from './run.js';

const runSchema = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  // Runs before --samples had one reply per pair and no provider / mood source.
  samples: z.number().int().positive().default(1),
  situations: z.array(situationSchema),
  variants: z.array(variantSchema),
  outputs: z.array(
    z.object({
      situation: z.string(),
      variant: z.string(),
      sample: z.number().int().min(0).default(0),
      model: z.string(),
      provider: z.string().nullable().default(null),
      reply: z.string(),
      mood: z.string().nullable(),
      // Runs before expressions had none.
      expression: z.string().nullable().default(null),
      moodSource: z.enum(['tag', 'classifier']).nullable().default(null),
      raw: z.string().nullable(),
      // Runs before tool situations had no tool calls or verdicts.
      toolCalls: z.array(z.object({ name: z.string(), arguments: z.string() })).default([]),
      tool: z.object({ pass: z.boolean(), reason: z.string() }).nullable().default(null),
      inputTokens: z.number(),
      outputTokens: z.number(),
      costUsd: z.number(),
      latencyMs: z.number(),
      error: z.string().nullable(),
    }),
  ),
  // Runs before the closing classifier had none.
  closingChecks: z
    .array(
      z.object({
        situation: z.string(),
        expected: z.boolean(),
        leaving: z.boolean().nullable(),
        confidence: z.number().nullable(),
        activity: z.string().nullable(),
        pass: z.boolean(),
        error: z.string().nullable(),
      }),
    )
    .optional(),
});

/** The closing classifier line of a situation (not blind: one utility call per situation), or ''. */
export function closingText(run: VoicelabRun, situation: string): string {
  const c = run.closingChecks?.find((x) => x.situation === situation);
  if (!c) return '';
  const want = c.expected ? 'leaving' : 'staying';
  if (c.error !== null) return `closing: expected ${want}; classifier failed (${c.error})`;
  const got = `${c.leaving === true ? 'leaving' : 'staying'} ${String(c.confidence ?? '')}${c.activity !== null ? `, activity "${c.activity}"` : ''}`;
  return `closing ${c.pass ? 'PASS' : 'FAIL'}: expected ${want}, classifier ${got}`;
}

/** Read and validate a run's `run.json`. */
export function readRun(runDir: string): VoicelabRun {
  const { closingChecks, ...rest } = runSchema.parse(
    JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')),
  );
  return closingChecks ? { ...rest, closingChecks } : rest;
}

/** One candidate reply of a situation: a variant's n-th sample. */
export type Candidate = { variant: string; sample: number };

/** The unblinding key: per situation, which label is which candidate. */
export type VoicelabKey = {
  run: string;
  /** situation id → label (A, B, …) → candidate. */
  labels: Record<string, Record<string, Candidate>>;
  variants: { id: string; model: string }[];
  /** Tool situations: passes per variant (empty when the run had none). */
  toolScores?: Record<string, { pass: number; total: number }>;
};

const candidateSchema = z.union([
  z.object({ variant: z.string(), sample: z.number().int().min(0) }),
  // Keys written before --samples: label → variant id.
  z.string().transform((variant) => ({ variant, sample: 0 })),
]);
const keySchema = z.object({
  run: z.string(),
  labels: z.record(z.string(), z.record(z.string(), candidateSchema)),
  variants: z.array(z.object({ id: z.string(), model: z.string() })),
  toolScores: z.record(z.string(), z.object({ pass: z.number(), total: z.number() })).optional(),
});

/** Read a run's `key.json`. */
export function readKey(runDir: string): VoicelabKey {
  const { toolScores, ...rest } = keySchema.parse(
    JSON.parse(readFileSync(join(runDir, 'key.json'), 'utf8')),
  );
  return toolScores ? { ...rest, toolScores } : rest;
}

const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Fisher–Yates with an injected random source. */
function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    const x = a[i];
    const y = a[j];
    if (x === undefined || y === undefined) continue;
    a[i] = y;
    a[j] = x;
  }
  return a;
}

type Cell = {
  reply: string;
  mood: string | null;
  expression: string | null;
  failed: boolean;
  calls: { name: string; arguments: string }[];
  tool: { pass: boolean; reason: string } | null;
};

/**
 * Write a blind side-by-side report of a run: one row per situation, one
 * column per label; the labels are shuffled per situation so a column is not
 * a variant. Variant ids, models, costs and error texts stay out of the
 * report; `key.json` maps the labels back.
 */
export function writeReport(
  runDir: string,
  opts: { format: 'md' | 'html'; random?: () => number },
): { report: string; key: string } {
  const run = readRun(runDir);
  const random = opts.random ?? Math.random;
  const candidates: Candidate[] = run.variants.flatMap((v) =>
    Array.from({ length: run.samples }, (_, sample) => ({ variant: v.id, sample })),
  );
  const labels = LABELS.slice(0, candidates.length).split('');
  const key: VoicelabKey = {
    run: run.createdAt,
    labels: {},
    variants: run.variants.map((v) => ({ id: v.id, model: v.model })),
  };
  const rows = run.situations.map((s) => {
    const order = shuffle(candidates, random);
    key.labels[s.id] = Object.fromEntries(order.map((c, i) => [labels[i] ?? String(i), c]));
    const cells: Cell[] = order.map((c) => {
      const o = run.outputs.find(
        (x) => x.situation === s.id && x.variant === c.variant && x.sample === c.sample,
      );
      return o
        ? {
            reply: o.reply,
            mood: o.mood,
            expression: o.expression,
            failed: o.error !== null,
            calls: o.toolCalls,
            tool: o.tool,
          }
        : { reply: '', mood: null, expression: null, failed: true, calls: [], tool: null };
    });
    return { s, cells };
  });
  const scores = toolScores(run);
  if (scores) key.toolScores = scores;
  const reportPath = join(runDir, opts.format === 'md' ? 'report.md' : 'report.html');
  const keyPath = join(runDir, 'key.json');
  writeFileSync(
    reportPath,
    opts.format === 'md' ? markdown(run, labels, rows) : html(run, labels, rows),
  );
  writeFileSync(keyPath, `${JSON.stringify(key, null, 2)}\n`);
  // The same blind report as data, for the web platform (labels only, no variants).
  writeFileSync(
    join(runDir, 'report.json'),
    `${JSON.stringify(blindJson(run, labels, rows), null, 2)}\n`,
  );
  return { report: reportPath, key: keyPath };
}

/** Tool passes per variant, or undefined when the run had no tool situation. */
export function toolScores(
  run: VoicelabRun,
): Record<string, { pass: number; total: number }> | undefined {
  const scored = run.outputs.filter((o) => o.tool !== null || isToolSituation(run, o.situation));
  if (scored.length === 0) return undefined;
  const out: Record<string, { pass: number; total: number }> = {};
  for (const v of run.variants) out[v.id] = { pass: 0, total: 0 };
  for (const o of scored) {
    const s = out[o.variant] ?? { pass: 0, total: 0 };
    s.total += 1;
    if (o.tool?.pass === true) s.pass += 1;
    out[o.variant] = s;
  }
  return out;
}

function isToolSituation(run: VoicelabRun, id: string): boolean {
  return run.situations.some((s) => s.id === id && s.expect_tool !== undefined);
}

type Row = { s: VoicelabRun['situations'][number]; cells: Cell[] };

/** `report.json`: the blind report as data (`yukictl voicelab report`; the web platform shows it). */
export type BlindReport = {
  run: string;
  labels: string[];
  situations: {
    id: string;
    date: string | null;
    time: string | null;
    turn: string;
    lookFor: string;
    /** The last lines before the turn. */
    history: { from: 'person' | 'yuki'; text: string; at: string | null }[];
    reference: string | null;
    cells: {
      label: string;
      reply: string;
      mood: string | null;
      expression: string | null;
      failed: boolean;
    }[];
  }[];
};

function blindJson(run: VoicelabRun, labels: string[], rows: Row[]): BlindReport {
  return {
    run: run.createdAt,
    labels,
    situations: rows.map((r) => ({
      id: r.s.id,
      date: r.s.date ?? null,
      time: r.s.time ?? null,
      turn: r.s.turn,
      lookFor: r.s.look_for,
      history: r.s.history
        .slice(-8)
        .map((h) =>
          'yuki' in h
            ? { from: 'yuki' as const, text: h.yuki, at: h.at ?? null }
            : { from: 'person' as const, text: h.user, at: h.at ?? null },
        ),
      reference: r.s.reference ?? null,
      cells: r.cells.map((c, i) => ({
        label: labels[i] ?? String(i),
        reply: c.reply,
        mood: c.mood,
        expression: c.expression,
        failed: c.failed,
      })),
    })),
  };
}

const callText = (c: Cell): string => c.calls.map((k) => `⚙ ${k.name}(${k.arguments})`).join('\n');
const verdictText = (c: Cell): string =>
  c.tool === null ? '' : `${c.tool.pass ? 'PASS' : 'FAIL'}: ${c.tool.reason}`;

/** The mood and the code-chosen expression, e.g. `happy · (＾▽＾)`. */
const moodLabel = (c: Cell): string =>
  [c.mood, c.expression].filter((x): x is string => x !== null).join(' · ');
/** The reply as it would be delivered: with the expression at the end. */
const withExpression = (c: Cell): string =>
  c.expression !== null ? `${c.reply} ${c.expression}` : c.reply;

const cellText = (c: Cell): string =>
  c.failed
    ? '(no reply: the call failed)'
    : [
        verdictText(c),
        callText(c),
        c.reply === ''
          ? ''
          : `${moodLabel(c) !== '' ? `[${moodLabel(c)}] ` : ''}${withExpression(c)}`,
      ]
        .filter((x) => x !== '')
        .join('\n');

function markdown(run: VoicelabRun, labels: string[], rows: Row[]): string {
  const esc = (t: string): string => t.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
  return [
    `# Voicelab report (blind)`,
    '',
    `Run ${run.createdAt}. ${String(run.variants.length)} variants × ${String(run.samples)} samples, ${String(run.situations.length)} situations. Labels are shuffled per row; \`key.json\` unblinds them.`,
    '',
    `| situation | ${labels.join(' | ')} |`,
    `| --- | ${labels.map(() => '---').join(' | ')} |`,
    ...rows.map(
      (r) =>
        `| **${esc(r.s.id)}**<br>${esc(r.s.turn)}<br><br>*look for:* ${esc(r.s.look_for)}${closingText(run, r.s.id) !== '' ? `<br>*${esc(closingText(run, r.s.id))}*` : ''}${r.s.reference !== undefined ? `<br><br>*she actually said:* ${esc(r.s.reference)}` : ''} | ${r.cells.map((c) => esc(cellText(c))).join(' | ')} |`,
    ),
    '',
  ].join('\n');
}

function html(run: VoicelabRun, labels: string[], rows: Row[]): string {
  const esc = (t: string): string =>
    t
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/\r?\n/g, '<br>');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Voicelab report (blind)</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;color:#1d1d1f;background:#fafafa}
table{border-collapse:collapse;width:100%;table-layout:fixed}
th,td{border:1px solid #d0d0d5;padding:8px;vertical-align:top;font-size:14px;line-height:1.4}
th{background:#eceef3;position:sticky;top:0}
td.sit{width:22%;background:#fff}
td.sit .look{color:#555;font-style:italic;margin-top:6px}
.mood{color:#6b4fbb;font-size:12px}
.failed{color:#a33}
.pass{color:#17702f;font-weight:600;font-size:12px}
.fail{color:#a33;font-weight:600;font-size:12px}
.call{font-family:ui-monospace,monospace;font-size:12px;background:#f0f0f4;padding:4px;margin:4px 0;word-break:break-all}
</style></head><body>
<h1>Voicelab report (blind)</h1>
<p>Run ${esc(run.createdAt)}. ${String(run.variants.length)} variants × ${String(run.samples)} samples, ${String(run.situations.length)} situations. Labels are shuffled per row; <code>key.json</code> unblinds them.</p>
<table><thead><tr><th>situation</th>${labels.map((l) => `<th>${l}</th>`).join('')}</tr></thead><tbody>
${rows
  .map(
    (r) =>
      `<tr><td class="sit"><b>${esc(r.s.id)}</b><br>${esc(r.s.turn)}<div class="look">look for: ${esc(r.s.look_for)}</div>${r.s.reference !== undefined ? `<div class="look">she actually said: ${esc(r.s.reference)}</div>` : ''}${closingText(run, r.s.id) !== '' ? `<div class="${run.closingChecks?.find((x) => x.situation === r.s.id)?.pass === true ? 'pass' : 'fail'}">${esc(closingText(run, r.s.id))}</div>` : ''}</td>${r.cells
        .map((c) =>
          c.failed
            ? '<td class="failed">(no reply: the call failed)</td>'
            : `<td>${c.tool !== null ? `<div class="${c.tool.pass ? 'pass' : 'fail'}">${esc(verdictText(c))}</div>` : ''}${c.calls.length > 0 ? `<div class="call">${esc(callText(c))}</div>` : ''}${moodLabel(c) !== '' ? `<div class="mood">${esc(moodLabel(c))}</div>` : ''}${esc(withExpression(c))}</td>`,
        )
        .join('')}</tr>`,
  )
  .join('\n')}
</tbody></table></body></html>
`;
}
