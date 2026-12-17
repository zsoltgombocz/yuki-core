import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createIdGenerator, zonedToUtc, type Clock, type Config, type Logger } from '@yuki/kernel';
import { createMemoryRepository, createMessageRepository, openDatabase } from '@yuki/memory';
import { createOpenRouterBackend, type ModelBackend } from '@yuki/llm';
import {
  loadExpressions,
  loadPersona,
  type ExpressionPools,
  type PersonaFiles,
} from '@yuki/persona';
import { readRun, toolScores, writeReport } from './report.js';
import { computeMetrics, formatMetrics, writeMetrics } from './metrics.js';
import { replaySituations, replayYaml } from './replay.js';
import { voicelabJob } from './job.js';
import { writeRankingsTemplate, exportTrainingData } from './finetune.js';
import {
  estimateCost,
  formatEstimate,
  MAX_CANDIDATES,
  openRunCalls,
  preparePairs,
  runLlmClient,
  runVoicelab,
} from './run.js';
import { loadSituations, loadVariants, type Variant } from './spec.js';

/** Options of `yukictl voicelab`. */
export type VoicelabArgs = {
  /** `[]` to run, `['report', <run>]` for a report. */
  positionals: string[];
  yes: boolean;
  html: boolean;
  /** Comma-separated situation ids. */
  only?: string;
  /** Comma-separated variant ids. */
  variant?: string;
  /** Replies per situation × variant, as typed (default `1`). */
  samples?: string;
  situationsDir: string;
  variantsFile: string;
  /** After the run: classify every reply for the per-variant metrics (small utility calls). */
  metrics?: boolean;
  /** `replay`: the span of the owner's DM, local `YYYY-MM-DD HH:MM`. */
  from?: string;
  to?: string;
  /** `job`: the request file root wrote, and the directory for `job.json`. */
  request?: string;
  out?: string;
};

/** Dependencies of {@link voicelabCommand}; `backend` is injected in tests. */
export type VoicelabDeps = {
  config: Config;
  clock: Clock;
  logger: Logger;
  out: (line: string) => void;
  backend?: ModelBackend;
  env: NodeJS.ProcessEnv;
};

const csv = (s: string | undefined): Set<string> | undefined =>
  s === undefined
    ? undefined
    : new Set(
        s
          .split(',')
          .map((x) => x.trim())
          .filter((x) => x !== ''),
      );

/**
 * `yukictl voicelab`: build every situation × variant context
 * from in-memory databases, show the cost estimate, and only with `--yes`
 * call the models and store the outputs under `{data_dir}/voicelab/<timestamp>/`.
 * `yukictl voicelab report <run>` writes the blind side-by-side report.
 */
export async function voicelabCommand(args: VoicelabArgs, deps: VoicelabDeps): Promise<number> {
  const { config, out } = deps;
  const sub = args.positionals[0];
  // A backend for live calls (runs, metrics); injected in tests.
  const backendFor = (): ModelBackend | string => {
    if (deps.backend) return deps.backend;
    if (config.llm.provider !== 'openrouter')
      return 'voicelab needs llm.provider: openrouter (use --config with a live config)';
    const apiKey = deps.env[config.llm.api_key_env];
    if (apiKey === undefined || apiKey === '')
      return `environment variable ${config.llm.api_key_env} is not set`;
    return createOpenRouterBackend({ apiKey, baseUrl: config.llm.base_url, clock: deps.clock });
  };
  if (sub === 'replay') return replayCommand(args, deps);
  if (sub === 'job') {
    if (args.request === undefined || args.out === undefined)
      return fail(out, 'usage: yukictl voicelab job --request <file> --out <dir>');
    return voicelabJob(
      { request: args.request, out: args.out, variantsFile: args.variantsFile },
      { ...deps, backendFor },
    );
  }
  if (sub === 'metrics') {
    const run = args.positionals[1];
    if (run === undefined) return fail(out, 'usage: yukictl voicelab metrics <run>');
    const dir = runDirOf(config, run);
    if (!existsSync(join(dir, 'run.json'))) return fail(out, `no voicelab run at ${dir}`);
    const backend = backendFor();
    if (typeof backend === 'string') return fail(out, backend);
    return metricsFor(dir, backend, deps);
  }
  if (sub === 'report' || sub === 'rate' || sub === 'export') {
    const run = args.positionals[1];
    if (run === undefined) {
      out(`usage: yukictl voicelab ${sub} <run>${sub === 'report' ? ' [--html]' : ''}`);
      return 2;
    }
    const dir =
      existsSync(run) && statSync(run).isDirectory()
        ? run
        : join(config.paths.data_dir, 'voicelab', run);
    if (!existsSync(join(dir, 'run.json'))) {
      out(`no voicelab run at ${dir}`);
      return 1;
    }
    if (sub === 'report') {
      const r = writeReport(dir, { format: args.html ? 'html' : 'md' });
      out(`report: ${r.report}`);
      out(`key (unblinds the labels): ${r.key}`);
      out(`next: yukictl voicelab rate ${run}`);
      return 0;
    }
    if (sub === 'rate') {
      const r = writeRankingsTemplate(dir);
      if (!r.ok) return fail(out, r.error.message);
      out(
        r.value.created
          ? `rankings template: ${r.value.path}`
          : `rankings already exist (kept as they are): ${r.value.path}`,
      );
      out(`fill in order (best first), optional note / edit; then: yukictl voicelab export ${run}`);
      return 0;
    }
    if (config.finetune.export_models.length === 0)
      return fail(out, 'finetune.export_models is empty: no model may be exported');
    const r = exportTrainingData(
      dir,
      join(config.paths.data_dir, 'finetune'),
      config.finetune.export_models,
    );
    if (!r.ok) return fail(out, r.error.message);
    out(`exported to ${r.value.dir}: ${String(r.value.sft)} SFT, ${String(r.value.dpo)} DPO pairs`);
    for (const [model, n] of Object.entries(r.value.skippedModels))
      out(`  skipped ${String(n)} candidate(s) of ${model} (not in finetune.export_models)`);
    if (r.value.unranked.length > 0) out(`  no usable ranking: ${r.value.unranked.join(', ')}`);
    return 0;
  }
  if (sub !== undefined) return fail(out, `unknown subcommand: ${sub}`);
  const samples = Number(args.samples ?? '1');
  if (!Number.isInteger(samples) || samples < 1)
    return fail(out, '--samples must be a positive integer');

  const situations = loadSituations(resolve(args.situationsDir));
  if (!situations.ok) return fail(out, situations.error.message);
  const variants = loadVariants(resolve(args.variantsFile));
  if (!variants.ok) return fail(out, variants.error.message);
  const only = csv(args.only);
  const onlyVariants = csv(args.variant);
  const pickedSituations = situations.value.filter((s) => !only || only.has(s.id));
  const pickedVariants = variants.value.filter((v) => !onlyVariants || onlyVariants.has(v.id));
  if (pickedSituations.length === 0 || pickedVariants.length === 0)
    return fail(out, 'no situation or variant left after --only / --variant');

  const personas = new Map<string, PersonaFiles>();
  const personaFor = (v: Variant): PersonaFiles => {
    const dir = resolve(v.persona_dir ?? config.paths.persona_dir);
    const known = personas.get(dir);
    if (known) return known;
    const p = loadPersona(dir);
    if (!p.ok) throw new Error(`voicelab: variant ${v.id}: ${p.error.message}`);
    personas.set(dir, p.value);
    return p.value;
  };
  // Expression pools of each variant's persona, when expressions are enabled.
  const poolsByDir = new Map<string, ExpressionPools | undefined>();
  const poolsFor = (v: Variant): ExpressionPools | undefined => {
    if (!config.expressions.enabled) return undefined;
    const dir = resolve(v.persona_dir ?? config.paths.persona_dir);
    if (poolsByDir.has(dir)) return poolsByDir.get(dir);
    const r = loadExpressions(dir);
    if (!r.ok) throw new Error(`voicelab: variant ${v.id}: ${r.error.message}`);
    poolsByDir.set(dir, r.value);
    return r.value;
  };
  let pairs;
  try {
    pairs = preparePairs(
      config,
      pickedSituations,
      pickedVariants,
      personaFor,
      deps.clock.now(),
      poolsFor,
    );
  } catch (e) {
    return fail(out, e instanceof Error ? e.message : String(e));
  }
  if (pickedVariants.length * samples > MAX_CANDIDATES)
    return fail(
      out,
      `variants × samples must be at most ${String(MAX_CANDIDATES)} (report labels A–Z)`,
    );
  out(
    `${String(pickedSituations.length)} situations × ${String(pickedVariants.length)} variants × ${String(samples)} samples = ${String(pairs.length * samples)} calls`,
  );
  out(formatEstimate(estimateCost(pairs, config, samples)));
  if (!args.yes) {
    out('Nothing was sent. Run again with --yes to call the models.');
    return 0;
  }

  const backend = backendFor();
  if (typeof backend === 'string') return fail(out, backend);
  const stamp = deps.clock.now().toISOString().replace(/[:.]/g, '-');
  const outDir = join(config.paths.data_dir, 'voicelab', stamp);
  const run = await runVoicelab(
    {
      config,
      backend,
      clock: deps.clock,
      logger: deps.logger,
      outDir,
      samples,
    },
    pairs,
  );
  const failed = run.outputs.filter((o) => o.error !== null);
  const cost = run.outputs.reduce((s, o) => s + o.costUsd, 0);
  out(
    `stored ${String(run.outputs.length)} outputs in ${outDir} (cost $${cost.toFixed(4)}${failed.length > 0 ? `, ${String(failed.length)} failed` : ''})`,
  );
  for (const f of failed)
    out(`  failed: ${f.situation} × ${f.variant} #${String(f.sample)}: ${f.error ?? ''}`);
  const scores = toolScores(run);
  if (scores) {
    out('tool situations (pass / total):');
    for (const [variant, sc] of Object.entries(scores))
      out(`  ${variant.padEnd(16)} ${String(sc.pass)}/${String(sc.total)}`);
  }
  if (args.metrics === true && failed.length < run.outputs.length)
    await metricsFor(outDir, backend, deps);
  out(`next: yukictl voicelab report ${stamp} [--html]`);
  return failed.length === run.outputs.length ? 1 : 0;
}

/** A run directory: a path, or a run name under `{data_dir}/voicelab`. */
function runDirOf(config: Config, run: string): string {
  return existsSync(run) && statSync(run).isDirectory()
    ? run
    : join(config.paths.data_dir, 'voicelab', run);
}

/** Classify a run's replies and write `metrics.json`; prints the per-variant table. */
async function metricsFor(dir: string, backend: ModelBackend, deps: VoicelabDeps): Promise<number> {
  const { db, calls } = openRunCalls(dir, deps.clock);
  try {
    const llm = runLlmClient(
      { backend, config: deps.config, clock: deps.clock, logger: deps.logger },
      calls,
    );
    const m = await computeMetrics(readRun(dir), llm);
    deps.out(`metrics: ${writeMetrics(dir, m)}`);
    for (const l of formatMetrics(m)) deps.out(`  ${l}`);
    return 0;
  } finally {
    db.close();
  }
}

/** Parse local `YYYY-MM-DD HH:MM` into an instant. */
function localInstant(text: string | undefined, tz: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(text?.trim() ?? '');
  if (!m) return undefined;
  return zonedToUtc(
    {
      year: Number(m[1]),
      month: Number(m[2]),
      day: Number(m[3]),
      hour: Number(m[4]),
      minute: Number(m[5]),
    },
    tz,
  );
}

/**
 * `yukictl voicelab replay --from <local> --to <local>` (owner only): turn the
 * owner's DM in that span into a situations file under
 * `{data_dir}/voicelab/replays/` (0600, private), for `--situations <file>`.
 */
function replayCommand(args: VoicelabArgs, deps: VoicelabDeps): number {
  const { config, out } = deps;
  const tz = config.timezone;
  const from = localInstant(args.from, tz);
  const to = localInstant(args.to, tz);
  if (!from || !to || to <= from)
    return fail(
      out,
      'usage: yukictl voicelab replay --from "YYYY-MM-DD HH:MM" --to "YYYY-MM-DD HH:MM" (same day, local time)',
    );
  const dbFile = join(config.paths.data_dir, 'yuki.db');
  if (!existsSync(dbFile)) return fail(out, `no database at ${dbFile}`);
  const db = openDatabase(dbFile);
  try {
    const clock = deps.clock;
    const ids = createIdGenerator({ clock });
    const situations = replaySituations({
      messages: createMessageRepository(db, { clock, ids }),
      memories: createMemoryRepository(db, { clock, ids }),
      owner: { id: config.owner.person_id, name: config.owner.display_name },
      lane: `discord:dm:${config.owner.person_id.split(':')[1] ?? ''}`,
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: tz,
    });
    if (situations.length === 0) return fail(out, 'no owner message in that span');
    const dir = join(config.paths.data_dir, 'voicelab', 'replays');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `replay-${from.toISOString().replace(/[:.]/g, '-')}.yaml`);
    writeFileSync(file, replayYaml(situations), { mode: 0o600 });
    out(`${String(situations.length)} turns from the owner's DM → ${file}`);
    out(
      `next: yukictl voicelab --situations ${dir} --only ${situations.map((x) => x.id).join(',')} --variant <ids> --metrics`,
    );
    return 0;
  } finally {
    db.close();
  }
}

function fail(out: (line: string) => void, message: string): number {
  out(`voicelab: ${message}`);
  return 2;
}
