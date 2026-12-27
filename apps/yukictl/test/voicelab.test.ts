import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createNullLogger, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createFakeLlm } from '@yuki/llm';
import { migrate, openDatabase } from '@yuki/memory';
import { loadPersona } from '@yuki/persona';
import { describe, expect, it } from 'vitest';
import { readKey, writeReport } from '../src/voicelab/report.js';
import { estimateCost, preparePairs } from '../src/voicelab/run.js';
import { loadSituations, loadVariants, type Variant } from '../src/voicelab/spec.js';
import { voicelabCommand } from '../src/voicelab/cli.js';

const root = resolve(import.meta.dirname, '../../..');
const DOCS = join(root, 'apps/yukictl/voicelab');
/** The mechanics are tested on a fixed variant list, not the shipped one. */
const VARIANTS = join(import.meta.dirname, 'fixtures/variants.yaml');

function config(dataDir: string): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  return {
    ...c,
    paths: { ...c.paths, data_dir: dataDir, persona_dir: join(root, 'persona') },
    llm: {
      ...c.llm,
      prices: {
        'anthropic/claude-haiku-5.5': { input_per_mtok: 0.1, output_per_mtok: 0.5 },
        'anthropic/claude-sonnet-5.5': { input_per_mtok: 3, output_per_mtok: 15 },
      },
    },
  };
}
const persona = unwrap(loadPersona(join(root, 'persona')));
const DAY = new Date('2026-12-12T12:00:00Z');
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

function liveDataDir(): { dir: string; db: string } {
  const dir = mkdtempSync(join(tmpdir(), 'voicelab-'));
  const db = join(dir, 'yuki.db');
  const live = openDatabase(db);
  unwrap(migrate(live, { clock: createFakeClock() }));
  live.exec("CREATE TABLE canary (v TEXT); INSERT INTO canary VALUES ('live');");
  live.pragma('wal_checkpoint(TRUNCATE)');
  live.close();
  return { dir, db };
}

async function run(
  args: Partial<Parameters<typeof voicelabCommand>[0]>,
  cfg: Config,
  fake = createFakeLlm({ defaultReply: '[mood: teasing]\nhehe' }),
) {
  const lines: string[] = [];
  const code = await voicelabCommand(
    {
      positionals: [],
      yes: false,
      html: false,
      situationsDir: DOCS,
      variantsFile: VARIANTS,
      ...args,
    },
    {
      config: cfg,
      clock: createFakeClock(DAY),
      logger: createNullLogger(),
      out: (l) => lines.push(l),
      backend: fake,
      env: {},
    },
  );
  return { code, lines, fake };
}

describe('voicelab inputs', () => {
  it('the shipped situations and variants parse', () => {
    const s = unwrap(loadSituations(DOCS));
    const v = unwrap(loadVariants(join(DOCS, 'variants.yaml')));
    // examples.yaml (17 voice situations), closings.yaml (4), outreach.yaml (3), pages.yaml (2), time.yaml and tools.yaml (5 scored tool situations).
    expect(s).toHaveLength(32);
    expect(s.filter((x) => x.outreach !== undefined).map((x) => x.outreach?.kind)).toEqual([
      'follow_up',
      'share',
      'check_in',
      'follow_up',
    ]);
    // pages.yaml: a person page with a running joke, and an activity that ended.
    expect(s.find((x) => x.id === 'running-joke')?.person_page).toContain('Running jokes');
    expect(s.find((x) => x.id === 'activity-ended-follow-up')?.threads).toEqual([
      { text: 'Morgan was watching a new thriller at the cinema tonight.', ends_at: '22:00' },
    ]);
    expect(s.filter((x) => x.expect_tool !== undefined).map((x) => x.expect_tool?.name)).toEqual([
      'schedule_once',
      'schedule_once',
      'web_search',
      'remember',
      'web_search',
    ]);
    expect(v.map((x) => x.id)).toEqual([
      'qwen-base',
      'qwen-strong',
      'haiku-strong',
      'sonnet-strong',
      'qwen-tuned',
      'gemma-tuned',
      'haiku-tuned',
      'sonnet-ref',
      'deepseek-pro',
    ]);
    expect(v.find((x) => x.id === 'qwen-tuned')).toMatchObject({
      temperature: 0.7,
      mood_mode: 'post_classify',
      provider: { allow_fallbacks: false, quantizations: ['fp8', 'bf16', 'fp16'] },
    });
  });

  it('builds each situation with the real context builder, per variant', () => {
    const situations = unwrap(loadSituations(DOCS));
    const variants = unwrap(loadVariants(VARIANTS));
    const byId = (id: string) => situations.filter((s) => s.id === id);
    const base = variants.filter((v) => v.id === 'qwen-base');
    const strong = variants.filter((v) => v.id === 'haiku-strong');
    const cfg = config('/nonexistent');
    const text = (p: ReturnType<typeof preparePairs>[number]) =>
      JSON.stringify(p.ctx.built.messages);

    const [coffee] = preparePairs(cfg, byId('coffee-already'), strong, () => persona, DAY);
    expect(text(coffee ?? never())).toContain('work starts at 7:30');
    expect(text(coffee ?? never())).toContain('Gaia black hole');
    expect(text(coffee ?? never())).toContain('inner_state');
    expect(text(coffee ?? never())).toContain('Style examples for this moment');

    const [plain] = preparePairs(cfg, byId('coffee-already'), base, () => persona, DAY);
    expect(text(plain ?? never())).not.toContain('inner_state');
    expect(text(plain ?? never())).not.toContain('Style examples for this moment');
    expect(text(plain ?? never())).toContain('## 12.'); // the whole file in the core

    const [pub] = preparePairs(cfg, byId('public-dm-mention'), strong, () => persona, DAY);
    expect(pub?.ctx.speaker).toBe('Taylor');
    expect(text(pub ?? never())).toContain('Taylor: hey yuki, I sent you a DM');

    const [ignored] = preparePairs(cfg, byId('ignored-for-hours'), strong, () => persona, DAY);
    expect(text(ignored ?? never())).toContain('[your idea] You decided to write to');
    expect(text(ignored ?? never())).toContain("how's the morning going?");

    // Outreach situations carry the kind and its thread or item as data.
    const [follow] = preparePairs(cfg, byId('outreach-follow-up-game'), strong, () => persona, DAY);
    expect(text(follow ?? never())).toContain('What to write: follow up');
    expect(text(follow ?? never())).toContain('play the new Zelda last night');
    const [share] = preparePairs(cfg, byId('outreach-share-article'), strong, () => persona, DAY);
    expect(text(share ?? never())).toContain('What to write: share something you found');
    expect(text(share ?? never())).toContain('Elysia chlorotica');
    // An unanswered outreach earlier today: seen as hers, unanswered; the reply before it is not.
    const [after] = preparePairs(
      cfg,
      byId('outreach-after-unanswered'),
      strong,
      () => persona,
      DAY,
    );
    const t = text(after ?? never());
    expect(t).toContain('you wrote to them first 1 time(s) (10:13)');
    expect(t).toContain('did you survive the first heist');
    expect(t).not.toContain('- <data source=\\"message\\">\\ngood luck');
    expect(t).toContain('What to write: a light check-in');
    // Time grounding: clock time and how long ago, by code; the turn says now.
    const [hour] = preparePairs(
      cfg,
      byId('in-an-hour-said-15-min-ago'),
      strong,
      () => persona,
      DAY,
    );
    const h = text(hour ?? never());
    expect(h).toContain(
      '[12:52, 15 min ago] Morgan: meeting finally over. brewing coffee in an hour',
    );
    expect(h).toContain('[13:07, now] Morgan: just lying on the couch');
  });

  it('the closing situation gets the closing instruction and no "on your mind" item', () => {
    const cfg = config('/x');
    const strong = unwrap(loadVariants(VARIANTS)).filter((v) => v.id === 'haiku-strong');
    const all = unwrap(loadSituations(DOCS));
    const [pair] = preparePairs(
      cfg,
      all.filter((x) => x.id === 'closing-after-the-movie'),
      strong,
      () => persona,
      DAY,
    );
    const t = JSON.stringify((pair ?? never()).ctx.built.messages);
    expect(t).toContain('Reply short and warm, and open no new topic');
    expect(t).not.toContain('On your mind today');
  });

  it('the cost estimate uses the built contexts and llm.prices; unknown prices are flagged', () => {
    const situations = unwrap(loadSituations(DOCS)).slice(0, 2);
    const variants = unwrap(loadVariants(VARIANTS));
    const e = estimateCost(
      preparePairs(config('/x'), situations, variants, () => persona, DAY),
      config('/x'),
    );
    expect(e.rows.map((r) => [r.variant, r.calls])).toEqual([
      ['qwen-base', 2],
      ['qwen-strong', 2],
      ['haiku-strong', 2],
      ['sonnet-strong', 2],
    ]);
    expect(e.unpriced).toEqual(['qwen/qwen3.8-27b']);
    const haiku = e.rows.find((r) => r.variant === 'haiku-strong');
    expect(haiku?.usd).toBeCloseTo(((haiku?.inputTokens ?? 0) * 0.1 + 800 * 0.5) / 1e6, 10);
  });
});

describe('yukictl voicelab', () => {
  // It builds every shipped situation with the real context builder: 2–7 s on a busy machine,
  // close to the 5 s default, so it gets its own limit (the assertions are unchanged).
  it('shows the cost estimate and sends nothing without --yes', { timeout: 20_000 }, async () => {
    const { dir } = liveDataDir();
    const r = await run({}, config(dir));
    expect(r.code).toBe(0);
    expect(r.lines.join('\n')).toContain('Cost estimate');
    expect(r.lines.at(-1)).toBe('Nothing was sent. Run again with --yes to call the models.');
    expect(r.fake.requests).toHaveLength(0);
    expect(readdirSync(dir).sort()).toEqual(['yuki.db']);
  });

  it('with --yes: estimate first, every call recorded in the run, and the live DB is never touched', async () => {
    const { dir, db } = liveDataDir();
    const before = sha(db);
    const r = await run({ yes: true, only: 'compliment,gta-evening' }, config(dir));
    expect(r.code).toBe(0);
    const out = r.lines.join('\n');
    expect(out.indexOf('Cost estimate')).toBeLessThan(out.indexOf('stored 8 outputs'));
    expect(r.fake.requests.map((x) => x.model).sort()).toEqual([
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-sonnet-5.5',
      'qwen/qwen3.8-27b',
      'qwen/qwen3.8-27b',
      'qwen/qwen3.8-27b',
      'qwen/qwen3.8-27b',
    ]);
    expect(r.fake.requests.map((x) => x.request.temperature).sort()).toEqual([
      0.7, 0.7, 0.95, 0.95, 0.95, 0.95, 0.95, 0.95,
    ]);
    // the live database: same bytes, no WAL or journal next to it
    expect(sha(db)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['voicelab', 'yuki.db']);
    const [stamp] = readdirSync(join(dir, 'voicelab'));
    const runDir = join(dir, 'voicelab', stamp ?? '');
    const runJson = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')) as {
      outputs: { reply: string; mood: string }[];
    };
    expect(runJson.outputs).toHaveLength(8);
    expect(runJson.outputs[0]).toMatchObject({ reply: 'hehe', mood: 'teasing' });
    const calls = openDatabase(join(runDir, 'calls.db'));
    expect(
      calls.prepare('SELECT COUNT(*) AS n FROM llm_calls WHERE purpose = ?').get('voicelab'),
    ).toEqual({ n: 8 });
    calls.close();
    expect(readdirSync(join(runDir, 'requests'))).toHaveLength(8);
  });

  it('a variant may set its reasoning effort; required-reasoning models are clamped', async () => {
    const { dir } = liveDataDir();
    const variants = join(dir, 'variants.yaml');
    writeFileSync(
      variants,
      [
        '- { id: a, model: anthropic/claude-haiku-5.5, inner_state: true, dynamic_examples: true, temperature: 0.9, reasoning: medium }',
        '- { id: b, model: anthropic/claude-sonnet-5.5, inner_state: true, dynamic_examples: true, temperature: 0.9 }',
      ].join('\n'),
    );
    const cfg = config(dir);
    const withCap: Config = {
      ...cfg,
      llm: {
        ...cfg.llm,
        capabilities: {
          ...cfg.llm.capabilities,
          'anthropic/claude-sonnet-5.5': {
            images: true,
            reasoning: { required: true, min_effort: 'low' },
          },
        },
      },
    };
    const r = await run({ yes: true, only: 'compliment', variantsFile: variants }, withCap);
    expect(r.code).toBe(0);
    expect(r.fake.requests.map((x) => [x.model, x.reasoning])).toEqual([
      ['anthropic/claude-haiku-5.5', 'medium'],
      ['anthropic/claude-sonnet-5.5', 'low'],
    ]);
  });

  it('the report hides variant names until unblinded with key.json', async () => {
    const { dir } = liveDataDir();
    const fake = createFakeLlm().respond(
      (_req, model) => `reply from ${model.split('/')[0] === 'qwen' ? 'one' : 'other'} side`,
    );
    await run({ yes: true, only: 'compliment,gta-evening,disagree' }, config(dir), fake);
    const [stamp] = readdirSync(join(dir, 'voicelab'));
    const lines: string[] = [];
    for (const html of [false, true]) {
      const code = await voicelabCommand(
        {
          positionals: ['report', stamp ?? ''],
          yes: false,
          html,
          situationsDir: DOCS,
          variantsFile: VARIANTS,
        },
        {
          config: config(dir),
          clock: createFakeClock(DAY),
          logger: createNullLogger(),
          out: (l) => lines.push(l),
          env: {},
        },
      );
      expect(code).toBe(0);
    }
    const runDir = join(dir, 'voicelab', stamp ?? '');
    const variants: Variant[] = unwrap(loadVariants(VARIANTS));
    for (const file of ['report.md', 'report.html']) {
      const report = readFileSync(join(runDir, file), 'utf8');
      for (const v of variants) {
        expect(report).not.toContain(v.id);
        expect(report).not.toContain(v.model);
      }
      expect(report).toContain('look for');
    }
    const key = readKey(runDir);
    for (const id of ['compliment', 'gta-evening', 'disagree']) {
      expect(Object.keys(key.labels[id] ?? {})).toEqual(['A', 'B', 'C', 'D']);
      expect(
        Object.values(key.labels[id] ?? {})
          .map((c) => c.variant)
          .sort(),
      ).toEqual(variants.map((v) => v.id).sort());
    }
  });

  it('labels are shuffled per situation (seeded)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voicelab-report-'));
    const variants = unwrap(loadVariants(VARIANTS));
    const situations = unwrap(loadSituations(DOCS));
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({
        version: 1,
        createdAt: '2026-12-12T12:00:00Z',
        situations,
        variants,
        outputs: situations.flatMap((s) =>
          variants.map((v) => ({
            situation: s.id,
            variant: v.id,
            model: v.model,
            reply: `r ${v.id}`,
            mood: null,
            raw: null,
            inputTokens: 0,
            outputTokens: 0,
            costUsd: 0,
            latencyMs: 0,
            error: null,
          })),
        ),
      }),
    );
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    writeReport(dir, { format: 'md', random });
    const key = readKey(dir);
    const orders = new Set(
      Object.values(key.labels).map((l) =>
        Object.values(l)
          .map((c) => c.variant)
          .join(','),
      ),
    );
    expect(orders.size).toBeGreaterThan(1);
    // the replies name the variants here, so only check the table holds the labels
    expect(readFileSync(join(dir, 'report.md'), 'utf8')).toContain('| situation | A | B | C | D |');
  });

  it('report cells show the code-chosen expression with the mood', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voicelab-report-'));
    const variants = unwrap(loadVariants(VARIANTS)).slice(0, 1);
    const situations = unwrap(loadSituations(DOCS)).slice(0, 1);
    const base = {
      variant: variants[0]?.id ?? '',
      model: variants[0]?.model ?? '',
      raw: null,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      latencyMs: 0,
      error: null,
    };
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({
        version: 1,
        createdAt: '2026-12-13T12:00:00Z',
        situations,
        variants,
        outputs: [
          {
            ...base,
            situation: situations[0]?.id,
            reply: 'hehe',
            mood: 'teasing',
            expression: '(￢‿￢ )',
          },
        ],
      }),
    );
    writeReport(dir, { format: 'md', random: () => 0 });
    const md = readFileSync(join(dir, 'report.md'), 'utf8');
    expect(md).toContain('[teasing · (￢‿￢ )] hehe (￢‿￢ )');
  });
});

function never(): never {
  throw new Error('missing pair');
}
