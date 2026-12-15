import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createNullLogger, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createFakeLlm, type FakeLlm } from '@yuki/llm';
import { describe, expect, it } from 'vitest';
import { voicelabCommand, type VoicelabArgs } from '../src/voicelab/cli.js';
import { readKey, readRun } from '../src/voicelab/report.js';

const root = resolve(import.meta.dirname, '../../..');
const DOCS = join(root, 'apps/yukictl/voicelab');
const DAY = new Date('2026-12-12T12:00:00Z');

/** Two exportable variants (one post_classify, pinned) and one comparison model. */
const VARIANTS = [
  '- { id: q, model: qwen/qwen3.8-27b, inner_state: true, dynamic_examples: true, temperature: 0.7, mood_mode: post_classify, min_p: 0.05, provider: { order: [deepinfra], allow_fallbacks: false, quantizations: [fp8] } }',
  '- { id: s, model: anthropic/claude-sonnet-5.5, inner_state: true, dynamic_examples: true, temperature: 0.95 }',
].join('\n');

function setup(exportModels: string[] = ['qwen/qwen3.8-27b']): {
  dir: string;
  cfg: Config;
  variants: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'finetune-'));
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const variants = join(dir, 'variants.yaml');
  writeFileSync(variants, VARIANTS);
  return {
    dir,
    variants,
    cfg: {
      ...c,
      paths: { ...c.paths, data_dir: dir, persona_dir: join(root, 'persona') },
      finetune: { export_models: exportModels },
    },
  };
}

/** Qwen replies "q<n>" (with a stray tag fragment), Sonnet "s<n>"; the utility model labels moods. */
function fakeModels(): FakeLlm {
  let n = 0;
  return createFakeLlm().respond((req, model) => {
    if (model === 'fake/utility') return '{"mood":"shy"}';
    n += 1;
    return model.startsWith('qwen/')
      ? { content: `[mood: shy\nq${String(n)}`, provider: 'DeepInfra' }
      : `[mood: happy]\ns${String(n)}`;
  });
}

async function cmd(
  args: Partial<VoicelabArgs>,
  cfg: Config,
  variants: string,
  fake?: FakeLlm,
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await voicelabCommand(
    {
      positionals: [],
      yes: false,
      html: false,
      situationsDir: DOCS,
      variantsFile: variants,
      ...args,
    },
    {
      config: cfg,
      clock: createFakeClock(DAY),
      logger: createNullLogger(),
      out: (l) => lines.push(l),
      ...(fake ? { backend: fake } : {}),
      env: {},
    },
  );
  return { code, lines };
}

async function ranRun(cfg: Config, variants: string, samples = '2') {
  const fake = fakeModels();
  const r = await cmd({ yes: true, only: 'compliment,disagree', samples }, cfg, variants, fake);
  expect(r.code).toBe(0);
  const [stamp] = readdirSync(join(cfg.paths.data_dir, 'voicelab'));
  const runDir = join(cfg.paths.data_dir, 'voicelab', stamp ?? '');
  return { fake, runDir, stamp: stamp ?? '', lines: r.lines };
}

describe('voicelab --samples and post_classify', () => {
  it('asks each variant n times; a post_classify variant gets no tag instruction and a classified mood', async () => {
    const { cfg, variants } = setup();
    const { fake, runDir, lines } = await ranRun(cfg, variants);
    expect(lines.join('\n')).toContain('2 situations × 2 variants × 2 samples = 8 calls');
    expect(lines.join('\n')).toContain('mood-classify');
    const chat = fake.requests.filter((r) => r.model !== 'fake/utility');
    expect(chat).toHaveLength(8);
    const qwen = chat.filter((r) => r.model === 'qwen/qwen3.8-27b');
    const sonnet = chat.filter((r) => r.model === 'anthropic/claude-sonnet-5.5');
    // The variant's sampling and provider routing reach the request.
    expect(qwen[0]?.request).toMatchObject({
      temperature: 0.7,
      minP: 0.05,
      provider: { order: ['deepinfra'], allow_fallbacks: false, quantizations: ['fp8'] },
    });
    // post_classify: the rules' tag section is left out; inline keeps it.
    expect(JSON.stringify(qwen[0]?.request.messages)).not.toContain('[mood:');
    expect(JSON.stringify(sonnet[0]?.request.messages)).toContain('[mood:');
    // one classification per post_classify reply, on the utility role
    expect(fake.requests.filter((r) => r.model === 'fake/utility')).toHaveLength(4);

    const run = readRun(runDir);
    expect(run.samples).toBe(2);
    const q = run.outputs.filter((o) => o.variant === 'q');
    expect(q.map((o) => o.sample).sort()).toEqual([0, 0, 1, 1]);
    // the stray fragment is stripped; the mood comes from the classifier; the provider is kept
    expect(q[0]).toMatchObject({ mood: 'shy', moodSource: 'classifier', provider: 'DeepInfra' });
    expect(q[0]?.reply).toMatch(/^q\d+$/);
    expect(run.outputs.find((o) => o.variant === 's')).toMatchObject({
      mood: 'happy',
      moodSource: 'tag',
    });
  });

  it('labels every candidate (variant × sample) in the blind report', async () => {
    const { cfg, variants } = setup();
    const { runDir, stamp } = await ranRun(cfg, variants);
    expect((await cmd({ positionals: ['report', stamp] }, cfg, variants)).code).toBe(0);
    const key = readKey(runDir);
    const labels = key.labels.compliment ?? {};
    expect(Object.keys(labels)).toEqual(['A', 'B', 'C', 'D']);
    expect(
      Object.values(labels)
        .map((c) => `${c.variant}#${String(c.sample)}`)
        .sort(),
    ).toEqual(['q#0', 'q#1', 's#0', 's#1']);
  });

  it('refuses more candidates than report labels', async () => {
    const { cfg, variants } = setup();
    const r = await cmd({ samples: '14' }, cfg, variants);
    expect(r.code).toBe(2);
    expect(r.lines.join('\n')).toContain('at most 26');
  });
});

describe('voicelab rate / export', () => {
  async function ranked(
    exportModels: string[],
    rank: (labelOf: (situation: string, variant: string, sample: number) => string) => string,
  ) {
    const { cfg, variants } = setup(exportModels);
    const { runDir, stamp } = await ranRun(cfg, variants);
    expect((await cmd({ positionals: ['report', stamp] }, cfg, variants)).code).toBe(0);
    const rate = await cmd({ positionals: ['rate', stamp] }, cfg, variants);
    expect(rate.code).toBe(0);
    const template = readFileSync(join(runDir, 'rankings.yaml'), 'utf8');
    expect(template).toContain('compliment:\n  order: []');
    const key = readKey(runDir);
    const labelOf = (situation: string, variant: string, sample: number): string =>
      Object.entries(key.labels[situation] ?? {}).find(
        ([, c]) => c.variant === variant && c.sample === sample,
      )?.[0] ?? '?';
    writeFileSync(join(runDir, 'rankings.yaml'), rank(labelOf));
    // rate never overwrites the owner's rankings
    const again = await cmd({ positionals: ['rate', stamp] }, cfg, variants);
    expect(again.lines.join('\n')).toContain('kept as they are');
    const exp = await cmd({ positionals: ['export', stamp] }, cfg, variants);
    const dir = join(cfg.paths.data_dir, 'finetune', stamp);
    const read = (f: string): unknown[] =>
      existsSync(join(dir, f))
        ? readFileSync(join(dir, f), 'utf8')
            .split('\n')
            .filter((l) => l !== '')
            .map((l) => JSON.parse(l) as unknown)
        : [];
    return { exp, sft: read('sft.jsonl'), dpo: read('dpo.jsonl'), runDir, dir };
  }

  it('exports SFT and DPO from the rankings; Sonnet is never exported, even when ranked first', async () => {
    const { exp, sft, dpo, runDir } = await ranked(['qwen/qwen3.8-27b'], (l) =>
      [
        'compliment:',
        `  order: [${l('compliment', 's', 0)}, ${l('compliment', 'q', 1)}, ${l('compliment', 'q', 0)}, ${l('compliment', 's', 1)}]`,
        '  note: sonnet best, but comparison only',
        'disagree:',
        `  order: []`,
      ].join('\n'),
    );
    expect(exp.code).toBe(0);
    expect(exp.lines.join('\n')).toContain('1 SFT, 1 DPO');
    expect(exp.lines.join('\n')).toContain('skipped 2 candidate(s) of anthropic/claude-sonnet-5.5');
    expect(exp.lines.join('\n')).toContain('no usable ranking: disagree');
    const run = readRun(runDir);
    const reply = (variant: string, sample: number): string =>
      run.outputs.find(
        (o) => o.situation === 'compliment' && o.variant === variant && o.sample === sample,
      )?.reply ?? '?';
    const all = JSON.stringify([sft, dpo]);
    for (const o of run.outputs.filter((x) => x.variant === 's'))
      expect(all).not.toContain(`"${o.reply}"`);
    const [line] = sft as { messages: { role: string; content: string }[] }[];
    expect(line?.messages.at(-1)).toEqual({ role: 'assistant', content: reply('q', 1) });
    expect(line?.messages[0]?.role).toBe('system');
    expect(line?.messages.every((m) => typeof m.content === 'string')).toBe(true);
    expect(dpo[0]).toEqual({
      prompt: line?.messages.slice(0, -1),
      chosen: [{ role: 'assistant', content: reply('q', 1) }],
      rejected: [{ role: 'assistant', content: reply('q', 0) }],
    });
  });

  it('an edit replaces the chosen reply, and the original becomes a rejected one', async () => {
    const { sft, dpo } = await ranked(['qwen/qwen3.8-27b'], (l) =>
      [
        'compliment:',
        `  order: [${l('compliment', 'q', 0)}]`,
        '  edit: "...wait. you mean that? (⁄ ⁄•⁄ω⁄•⁄ ⁄)"',
      ].join('\n'),
    );
    const [line] = sft as { messages: { content: string }[] }[];
    expect(line?.messages.at(-1)?.content).toBe('...wait. you mean that? (⁄ ⁄•⁄ω⁄•⁄ ⁄)');
    expect(dpo).toHaveLength(1);
    expect(JSON.stringify(dpo[0])).toMatch(
      /"rejected":\[\{"role":"assistant","content":"q\d+"\}\]/,
    );
  });

  it('rejects unknown labels and an empty allowlist', async () => {
    const { exp } = await ranked(['qwen/qwen3.8-27b'], () => 'compliment:\n  order: [Z]');
    expect(exp.code).toBe(2);
    expect(exp.lines.join('\n')).toContain('unknown label(s) Z');

    const { exp: none } = await ranked([], () => 'compliment:\n  order: [A]');
    expect(none.code).toBe(2);
    expect(none.lines.join('\n')).toContain('finetune.export_models is empty');
  });
});
