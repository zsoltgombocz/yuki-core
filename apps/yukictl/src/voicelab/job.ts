import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createIdGenerator, zonedToUtc, type Config } from '@yuki/kernel';
import type { ModelBackend } from '@yuki/llm';
import { createMemoryRepository, createMessageRepository, openDatabase } from '@yuki/memory';
import {
  loadExpressions,
  loadPersona,
  type ExpressionPools,
  type PersonaFiles,
} from '@yuki/persona';
import { z } from 'zod';
import type { VoicelabDeps } from './cli.js';
import { computeMetrics, writeMetrics } from './metrics.js';
import { replaySituations } from './replay.js';
import { writeReport } from './report.js';
import {
  estimateCost,
  openRunCalls,
  preparePairs,
  runLlmClient,
  runVoicelab,
  type CostEstimate,
} from './run.js';
import { loadVariants, type Variant } from './spec.js';

/** A voicelab job from the web platform, as root hands it over (`request.json`). */
export const voicelabJobSchema = z.strictObject({
  mode: z.enum(['estimate', 'run']),
  /** Local `YYYY-MM-DD HH:MM`, same day. */
  from: z.string(),
  to: z.string(),
  variants: z.array(z.string()).min(1).max(6),
  samples: z.number().int().min(1).max(3),
  /** The spend cap of the run (the run's own budget guard), in USD. */
  maxUsd: z.number().positive().max(20),
  /** A persona directory to use instead of the live one (root prepared it). */
  personaDir: z.string().optional(),
});
export type VoicelabJob = z.infer<typeof voicelabJobSchema>;

/** `job.json`: what the job did, for root to pick up. */
export type VoicelabJobResult =
  | { status: 'running'; mode: VoicelabJob['mode'] }
  | {
      status: 'done';
      mode: VoicelabJob['mode'];
      turns: number;
      estimate: { calls: number; usd: number; unpriced: string[] };
      run?: string;
      costUsd?: number;
    }
  | { status: 'failed'; mode: VoicelabJob['mode']; code: string; message: string };

const summary = (e: CostEstimate, calls: number) => ({
  calls,
  usd: Math.round(e.totalUsd * 10_000) / 10_000,
  unpriced: e.unpriced,
});

/**
 * `yukictl voicelab job --request <file> --out <dir>` (as yuki, with the env
 * file; started by root for a web request): replay the owner's DM span, build
 * the chosen variants with the live persona or the one root prepared, and
 * either write the estimate, or run it with the spend cap as the run's own
 * budget, then the metrics and the blind report. `job.json` in `--out` says
 * how it went; the run itself is a normal voicelab run under
 * `{data_dir}/voicelab/<stamp>`.
 */
export async function voicelabJob(
  args: { request: string; out: string; variantsFile: string },
  deps: VoicelabDeps & { backendFor: () => ModelBackend | string },
): Promise<number> {
  const write = (r: VoicelabJobResult) => {
    writeFileSync(join(args.out, 'job.json'), `${JSON.stringify(r, null, 2)}\n`);
  };
  let job: VoicelabJob;
  try {
    job = voicelabJobSchema.parse(JSON.parse(readFileSync(args.request, 'utf8')));
  } catch {
    deps.out('voicelab job: invalid request');
    return 2;
  }
  const failed = (code: string, message: string): number => {
    write({ status: 'failed', mode: job.mode, code, message });
    deps.out(`voicelab job: ${message}`);
    return 1;
  };
  write({ status: 'running', mode: job.mode });
  // The run's own budget guard enforces the cap the owner confirmed.
  const config: Config = {
    ...deps.config,
    llm: {
      ...deps.config.llm,
      budget: { ...deps.config.llm.budget, daily_usd: job.maxUsd, on_exceeded: 'stop' },
    },
  };
  const tz = config.timezone;
  const parse = (t: string) => {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/.exec(t);
    return m ? { day: m[1] ?? '', minutes: Number(m[2]) * 60 + Number(m[3]) } : undefined;
  };
  const from = parse(job.from);
  const to = parse(job.to);
  if (!from || to?.day !== from.day || to.minutes <= from.minutes)
    return failed('bad_span', 'the span must be one local day, from before to');
  const instant = (day: string, minutes: number): string => {
    const [y, mo, d] = day.split('-').map(Number);
    return zonedToUtc(
      {
        year: y ?? 1970,
        month: mo ?? 1,
        day: d ?? 1,
        hour: Math.floor(minutes / 60),
        minute: minutes % 60,
      },
      tz,
    ).toISOString();
  };

  const db = openDatabase(join(config.paths.data_dir, 'yuki.db'));
  let situations;
  try {
    const ids = createIdGenerator({ clock: deps.clock });
    situations = replaySituations({
      messages: createMessageRepository(db, { clock: deps.clock, ids }),
      memories: createMemoryRepository(db, { clock: deps.clock, ids }),
      owner: { id: config.owner.person_id, name: config.owner.display_name },
      lane: `discord:dm:${config.owner.person_id.split(':')[1] ?? ''}`,
      from: instant(from.day, from.minutes),
      to: instant(to.day, to.minutes),
      timezone: tz,
    });
  } finally {
    db.close();
  }
  if (situations.length === 0) return failed('no_turns', 'no owner message in that span');

  const all = loadVariants(resolve(args.variantsFile));
  if (!all.ok) return failed('variants', all.error.message);
  const variants: Variant[] = [];
  for (const id of job.variants) {
    const v = all.value.find((x) => x.id === id);
    if (!v) return failed('unknown_variant', `no variant ${id}`);
    variants.push(job.personaDir !== undefined ? { ...v, persona_dir: job.personaDir } : v);
  }
  const personaDir = job.personaDir ?? config.paths.persona_dir;
  const persona = loadPersona(personaDir);
  if (!persona.ok) return failed('persona', persona.error.message);
  let pools: ExpressionPools | undefined;
  if (config.expressions.enabled) {
    const e = loadExpressions(personaDir);
    if (!e.ok) return failed('persona', e.error.message);
    pools = e.value;
  }
  const personaFor = (): PersonaFiles => persona.value;
  const pairs = preparePairs(
    config,
    situations,
    variants,
    personaFor,
    deps.clock.now(),
    () => pools,
  );
  const estimate = estimateCost(pairs, config, job.samples);
  const calls = pairs.length * job.samples;
  if (job.mode === 'estimate') {
    write({
      status: 'done',
      mode: 'estimate',
      turns: situations.length,
      estimate: summary(estimate, calls),
    });
    deps.out(
      `estimate: ${String(situations.length)} turns, ${String(calls)} calls, $${estimate.totalUsd.toFixed(4)}`,
    );
    return 0;
  }
  if (estimate.totalUsd > job.maxUsd)
    return failed(
      'over_budget',
      `the estimate $${estimate.totalUsd.toFixed(2)} is above the cap $${job.maxUsd.toFixed(2)}`,
    );
  const backend = deps.backendFor();
  if (typeof backend === 'string') return failed('backend', backend);
  const stamp = deps.clock.now().toISOString().replace(/[:.]/g, '-');
  const outDir = join(config.paths.data_dir, 'voicelab', stamp);
  mkdirSync(outDir, { recursive: true });
  const run = await runVoicelab(
    { config, backend, clock: deps.clock, logger: deps.logger, outDir, samples: job.samples },
    pairs,
  );
  if (run.outputs.every((o) => o.error !== null)) return failed('all_failed', 'every call failed');
  const opened = openRunCalls(outDir, deps.clock);
  try {
    const llm = runLlmClient(
      { backend, config, clock: deps.clock, logger: deps.logger },
      opened.calls,
    );
    writeMetrics(outDir, await computeMetrics(run, llm));
  } finally {
    opened.db.close();
  }
  writeReport(outDir, { format: 'html' });
  const costUsd = run.outputs.reduce((s, o) => s + o.costUsd, 0);
  write({
    status: 'done',
    mode: 'run',
    turns: situations.length,
    estimate: summary(estimate, calls),
    run: stamp,
    costUsd: Math.round(costUsd * 10_000) / 10_000,
  });
  deps.out(`run ${stamp}: ${String(run.outputs.length)} replies, $${costUsd.toFixed(4)}`);
  return 0;
}
