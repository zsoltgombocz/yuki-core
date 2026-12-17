import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Clock, Config, Logger } from '@yuki/kernel';
import {
  createBudgetGuard,
  createLlmClient,
  type LlmMessage,
  type LlmRequest,
  type ModelBackend,
} from '@yuki/llm';
import {
  createLlmClosingClassifier,
  createLlmMoodClassifier,
  stripSpeakerPrefix,
} from '@yuki/agent';
import { createIdGenerator, zonedToUtc } from '@yuki/kernel';
import {
  createLlmCallRepository,
  migrate,
  openDatabase,
  type Db,
  type LlmCallRepository,
} from '@yuki/memory';
import {
  chooseExpression,
  parseMoodTag,
  stripExpressions,
  type ExpressionPools,
  type PersonaFiles,
} from '@yuki/persona';
import type { Situation, Variant } from './spec.js';
import { buildSituationContext, variantMoodMode, type VoicelabContext } from './world.js';
import { scoreToolReply, type MadeCall, type ToolScore } from './tool-score.js';

/** Largest reply per call; also the output side of the cost estimate. */
export const VOICELAB_MAX_TOKENS = 400;
/** Estimate of the mood classifier's own prompt (instructions), in tokens. */
const CLASSIFY_PROMPT_TOKENS = 120;
/** The mood classifier's output cap. */
const CLASSIFY_MAX_TOKENS = 30;
/** Most candidates per situation (report labels A–Z). */
export const MAX_CANDIDATES = 26;

/** One situation × variant, with the context it will send. */
export type VoicelabPair = {
  situation: Situation;
  variant: Variant;
  ctx: VoicelabContext;
  /** Expression pools of the variant's persona; absent: replies stay as written. */
  pools?: ExpressionPools;
};

/** The day a situation happens on: its own `date` (a replay), else the run's day. */
function dayOf(situation: Situation, day: Date, tz: string): Date {
  if (situation.date === undefined) return day;
  const [y, m, d] = situation.date.split('-').map(Number);
  return zonedToUtc({ year: y ?? 1970, month: m ?? 1, day: d ?? 1, hour: 12, minute: 0 }, tz);
}

/** Build every pair's context (in-memory databases only). */
export function preparePairs(
  config: Config,
  situations: readonly Situation[],
  variants: readonly Variant[],
  personaFor: (variant: Variant) => PersonaFiles,
  day: Date,
  poolsFor?: (variant: Variant) => ExpressionPools | undefined,
): VoicelabPair[] {
  return situations.flatMap((situation) =>
    variants.map((variant) => {
      const pools = poolsFor?.(variant);
      return {
        situation,
        variant,
        ctx: buildSituationContext(
          config,
          personaFor(variant),
          situation,
          variant,
          dayOf(situation, day, config.timezone),
          {
            noExpressions: pools !== undefined,
          },
        ),
        ...(pools ? { pools } : {}),
      };
    }),
  );
}

/** Cost estimate per variant. `usd` is null when the model has no price. */
export type CostEstimate = {
  rows: {
    variant: string;
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    usd: number | null;
  }[];
  /** Sum of the priced rows. */
  totalUsd: number;
  /** Models without a price in `llm.prices`: the total is a lower bound. */
  unpriced: string[];
};

/** Estimate the cost from the built contexts and `llm.prices` (output: the token cap per call). */
export function estimateCost(
  pairs: readonly VoicelabPair[],
  config: Pick<Config, 'llm'>,
  samples = 1,
): CostEstimate {
  const rows = new Map<string, CostEstimate['rows'][number]>();
  const classify = {
    variant: 'mood-classify',
    model: config.llm.roles.utility.model,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    usd: 0 as number | null,
  };
  for (const p of pairs) {
    const row = rows.get(p.variant.id) ?? {
      variant: p.variant.id,
      model: p.variant.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      usd: 0,
    };
    row.calls += samples;
    row.inputTokens += p.ctx.built.tokens.total * samples;
    row.outputTokens += VOICELAB_MAX_TOKENS * samples;
    rows.set(p.variant.id, row);
    if (variantMoodMode(config, p.variant) === 'post_classify') {
      classify.calls += samples;
      classify.inputTokens += (CLASSIFY_PROMPT_TOKENS + VOICELAB_MAX_TOKENS) * samples;
      classify.outputTokens += CLASSIFY_MAX_TOKENS * samples;
    }
  }
  if (classify.calls > 0) rows.set(classify.variant, classify);
  const prices = config.llm.prices;
  const unpriced = new Set<string>();
  for (const row of rows.values()) {
    const price = prices[row.model];
    if (!price) {
      row.usd = null;
      unpriced.add(row.model);
      continue;
    }
    row.usd =
      (row.inputTokens * price.input_per_mtok + row.outputTokens * price.output_per_mtok) / 1e6;
  }
  const list = [...rows.values()];
  return {
    rows: list,
    totalUsd: list.reduce((s, r) => s + (r.usd ?? 0), 0),
    unpriced: [...unpriced],
  };
}

/** Render the estimate for the terminal. */
export function formatEstimate(e: CostEstimate): string {
  const lines = e.rows.map(
    (r) =>
      `  ${r.variant.padEnd(16)} ${r.model.padEnd(32)} ${String(r.calls).padStart(3)} calls  ~${String(r.inputTokens).padStart(7)} in  ≤${String(r.outputTokens).padStart(6)} out  ${r.usd === null ? 'price unknown' : `$${r.usd.toFixed(4)}`}`,
  );
  return [
    'Cost estimate (input from the built contexts, output at the cap; prices from llm.prices):',
    ...lines,
    `  total: ${e.unpriced.length > 0 ? 'at least ' : ''}$${e.totalUsd.toFixed(4)}${e.unpriced.length > 0 ? ` (no price for ${e.unpriced.join(', ')})` : ''}`,
  ].join('\n');
}

/** One reply of a run. */
export type VoicelabOutput = {
  situation: string;
  variant: string;
  /** Sample number of this variant on this situation (0-based, `--samples`). */
  sample: number;
  model: string;
  /** The provider that served the call (OpenRouter), when reported. */
  provider: string | null;
  /** Reply text without the mood tag (and without model-written emoji when expressions are on); empty on error. */
  reply: string;
  mood: string | null;
  /** The expression code chose for the mood, placed by the report; null when none. */
  expression: string | null;
  /** `tag`: the model's own; `classifier`: the utility model labelled it (post_classify). */
  moodSource: 'tag' | 'classifier' | null;
  raw: string | null;
  /** Tool calls the reply made (tool situations only offer tools). */
  toolCalls: MadeCall[];
  /** Automatic verdict of a tool situation; null elsewhere and on error. */
  tool: ToolScore | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs: number;
  error: string | null;
};

/** What a run wrote (`{data_dir}/voicelab/<timestamp>/run.json`). */
export type VoicelabRun = {
  version: 1;
  createdAt: string;
  /** Replies per situation × variant. */
  samples: number;
  situations: Situation[];
  variants: Variant[];
  outputs: VoicelabOutput[];
  /** The live closing classifier on situations with an expected `closing`. */
  closingChecks?: ClosingCheckResult[];
};

/** The closing classifier's answer on one situation, against the expected verdict. */
export type ClosingCheckResult = {
  situation: string;
  expected: boolean;
  leaving: boolean | null;
  confidence: number | null;
  activity: string | null;
  /** Counted verdict (after `context.closing.min_confidence`) equals the expected one. */
  pass: boolean;
  error: string | null;
};

/** Dependencies of {@link runVoicelab}. */
export type VoicelabRunDeps = {
  config: Config;
  backend: ModelBackend;
  clock: Clock;
  logger: Logger;
  /** The run directory to create, e.g. `{data_dir}/voicelab/<timestamp>`. */
  outDir: string;
  /** Replies per situation × variant (default 1). */
  samples?: number;
  /** Randomness of the expression choice (tests pin it). */
  random?: () => number;
};

/**
 * Call each pair's model once and store the outputs. Every call goes through
 * the guarded LLM client (budget guard, `llm_calls`), recorded in the run's
 * own `calls.db`, never in the live database.
 */
export async function runVoicelab(
  deps: VoicelabRunDeps,
  pairs: readonly VoicelabPair[],
): Promise<VoicelabRun> {
  mkdirSync(join(deps.outDir, 'requests'), { recursive: true });
  const db = openDatabase(join(deps.outDir, 'calls.db'));
  try {
    const m = migrate(db, { clock: deps.clock });
    if (!m.ok) throw new Error(`voicelab: migration failed: ${m.error.message}`);
    const calls = createLlmCallRepository(db, {
      clock: deps.clock,
      ids: createIdGenerator({ clock: deps.clock }),
    });
    const outputs: VoicelabOutput[] = [];
    const samples = deps.samples ?? 1;
    const closingChecks = await checkClosings(deps, pairs, calls);
    for (const p of pairs) {
      const role = {
        ...deps.config.llm.roles.chat,
        model: p.variant.model,
        fallback: [],
        temperature: p.variant.temperature,
      };
      const llmConfig = {
        ...deps.config.llm,
        roles: { ...deps.config.llm.roles, chat: role },
        reasoning: {
          ...deps.config.llm.reasoning,
          chat: p.variant.reasoning ?? deps.config.llm.reasoning.chat,
        },
      };
      const llm = createLlmClient({
        backend: deps.backend,
        config: llmConfig,
        budget: createBudgetGuard({
          config: { timezone: deps.config.timezone, llm: llmConfig },
          calls,
          clock: deps.clock,
          notify: () => undefined,
        }),
        calls,
        clock: deps.clock,
        logger: deps.logger,
        notify: () => undefined,
      });
      const moodMode = variantMoodMode(deps.config, p.variant);
      const classifier = createLlmMoodClassifier(llm);
      const messages: LlmMessage[] = p.ctx.built.messages;
      // The variant's own values go on the request: they win over the model's and the role's.
      const req: LlmRequest = {
        messages,
        maxTokens: VOICELAB_MAX_TOKENS,
        temperature: p.variant.temperature,
        ...(p.variant.top_p !== undefined ? { topP: p.variant.top_p } : {}),
        ...(p.variant.min_p !== undefined ? { minP: p.variant.min_p } : {}),
        ...(p.variant.repetition_penalty !== undefined
          ? { repetitionPenalty: p.variant.repetition_penalty }
          : {}),
        ...(p.variant.provider !== undefined ? { provider: p.variant.provider } : {}),
        ...(p.ctx.tools ? { tools: p.ctx.tools.definitions } : {}),
      };
      writeFileSync(
        join(deps.outDir, 'requests', `${p.situation.id}__${p.variant.id}.json`),
        `${JSON.stringify({ model: p.variant.model, temperature: p.variant.temperature, reasoning: llmConfig.reasoning.chat, mood_mode: moodMode, provider: req.provider ?? deps.config.llm.capabilities[p.variant.model]?.provider ?? null, tools: (req.tools ?? []).map((t) => t.name), messages }, null, 2)}\n`,
      );
      for (let sample = 0; sample < samples; sample++) {
        const r = await llm.complete(req, { role: 'chat', purpose: 'voicelab', origin: 'utility' });
        if (!r.ok) {
          outputs.push({
            situation: p.situation.id,
            variant: p.variant.id,
            sample,
            model: p.variant.model,
            provider: null,
            reply: '',
            mood: null,
            expression: null,
            moodSource: null,
            raw: null,
            toolCalls: [],
            tool: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            latencyMs: 0,
            error: `${r.error.code}: ${r.error.message}`,
          });
          continue;
        }
        // The same reply cleanup as the agent loop.
        const tagged = parseMoodTag(stripSpeakerPrefix(r.value.content));
        const parsed = { ...tagged, text: stripSpeakerPrefix(tagged.text).trim() };
        const toolCalls = r.value.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments }));
        const expect = p.situation.expect_tool;
        const tool =
          expect && p.ctx.tools
            ? scoreToolReply(expect, { content: r.value.content, toolCalls }, p.ctx.tools.specs, {
                timezone: deps.config.timezone,
                turnAt: p.ctx.turnAt,
              })
            : null;
        let mood: string | null = parsed.mood ?? null;
        let moodSource: VoicelabOutput['moodSource'] = mood !== null ? 'tag' : null;
        if (mood === null && moodMode === 'post_classify' && parsed.text !== '') {
          const m = await classifier.classify(parsed.text, new AbortController().signal);
          moodSource = 'classifier';
          if (m.ok) mood = m.value;
          else deps.logger.warn({ code: m.error.code }, 'voicelab: mood classification failed');
        }
        // The same expression stage as the daemon; one turn, so nothing is recent.
        let reply = parsed.text;
        let expression: string | null = null;
        if (p.pools && reply !== '') {
          reply = stripExpressions(reply, p.pools);
          expression =
            chooseExpression({
              pools: p.pools,
              mood: mood ?? undefined,
              recent: [],
              random: deps.random ?? Math.random,
            }).value ?? null;
        }
        outputs.push({
          situation: p.situation.id,
          variant: p.variant.id,
          sample,
          model: r.value.model,
          provider: r.value.provider ?? null,
          reply,
          mood,
          expression,
          moodSource,
          raw: r.value.content,
          toolCalls,
          tool,
          inputTokens: r.value.usage.inputTokens,
          outputTokens: r.value.usage.outputTokens,
          costUsd: r.value.costUsd,
          latencyMs: r.value.latencyMs,
          error: null,
        });
      }
    }
    const situations = [...new Map(pairs.map((p) => [p.situation.id, p.situation])).values()];
    const variants = [...new Map(pairs.map((p) => [p.variant.id, p.variant])).values()];
    const run: VoicelabRun = {
      version: 1,
      createdAt: deps.clock.now().toISOString(),
      samples,
      situations,
      variants,
      outputs,
      ...(closingChecks.length > 0 ? { closingChecks } : {}),
    };
    writeFileSync(join(deps.outDir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
    return run;
  } finally {
    db.close();
  }
}

/**
 * Run the live closing classifier once per situation that expects a verdict
 * (not per variant: it is the utility model's job), on the situation's
 * history and turn, through the guarded client of the run's own `calls.db`.
 */
/**
 * A guarded LLM client for a run's own calls (budget guard, `llm_calls` in the
 * run's `calls.db`): the closing checks and the reply metrics use it.
 */
export function runLlmClient(
  deps: Pick<VoicelabRunDeps, 'backend' | 'config' | 'clock' | 'logger'>,
  calls: ReturnType<typeof createLlmCallRepository>,
): ReturnType<typeof createLlmClient> {
  return createLlmClient({
    backend: deps.backend,
    config: deps.config.llm,
    budget: createBudgetGuard({
      config: { timezone: deps.config.timezone, llm: deps.config.llm },
      calls,
      clock: deps.clock,
      notify: () => undefined,
    }),
    calls,
    clock: deps.clock,
    logger: deps.logger,
    notify: () => undefined,
  });
}

/** The run's own `llm_calls` store (`calls.db` in the run directory). */
export function openRunCalls(runDir: string, clock: Clock): { db: Db; calls: LlmCallRepository } {
  const db = openDatabase(join(runDir, 'calls.db'));
  const m = migrate(db, { clock });
  if (!m.ok) throw new Error(`voicelab: migration failed: ${m.error.message}`);
  return {
    db,
    calls: createLlmCallRepository(db, { clock, ids: createIdGenerator({ clock }) }),
  };
}

async function checkClosings(
  deps: VoicelabRunDeps,
  pairs: readonly VoicelabPair[],
  calls: ReturnType<typeof createLlmCallRepository>,
): Promise<ClosingCheckResult[]> {
  const seen = new Map<string, VoicelabPair>();
  for (const p of pairs)
    if (p.situation.closing && !p.situation.turn.startsWith('[proactive'))
      seen.set(p.situation.id, p);
  if (seen.size === 0) return [];
  const llm = runLlmClient(deps, calls);
  const classifier = createLlmClosingClassifier(llm);
  const out: ClosingCheckResult[] = [];
  for (const [id, p] of seen) {
    const expected = p.situation.closing?.leaving ?? false;
    const lines = [
      ...p.situation.history.map((h) =>
        'yuki' in h
          ? { from: 'yuki' as const, text: h.yuki }
          : { from: 'person' as const, text: h.user },
      ),
      { from: 'person' as const, text: p.situation.turn },
    ];
    const r = await classifier.classify(
      { name: p.ctx.speaker, lines },
      new AbortController().signal,
    );
    if (!r.ok) {
      out.push({
        situation: id,
        expected,
        leaving: null,
        confidence: null,
        activity: null,
        pass: false,
        error: `${r.error.code}: ${r.error.message}`,
      });
      continue;
    }
    const counted =
      r.value.leaving && r.value.confidence >= deps.config.context.closing.min_confidence;
    out.push({
      situation: id,
      expected,
      leaving: r.value.leaving,
      confidence: r.value.confidence,
      activity: r.value.activity,
      pass: counted === expected,
      error: null,
    });
  }
  return out;
}
