import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, createNullLogger, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createFakeLlm } from '@yuki/llm';
import { describe, expect, it } from 'vitest';
import { voicelabCommand } from '../src/voicelab/cli.js';
import { readKey, readRun } from '../src/voicelab/report.js';
import { expectToolSchema } from '../src/voicelab/spec.js';
import { scoreToolReply } from '../src/voicelab/tool-score.js';
import { defineTool } from '@yuki/agent';
import { ok } from '@yuki/kernel';
import { z } from 'zod';

const root = resolve(import.meta.dirname, '../../..');
const TZ = 'Europe/Budapest';
// 22:10 in Budapest.
const TURN = new Date('2026-12-12T21:10:00Z');
const TOOLS = [
  defineTool({
    name: 'schedule_once',
    description: 'x',
    schema: z.strictObject({
      at: z.iso.datetime({ offset: true }),
      note: z.string(),
      requested: z.boolean(),
    }),
    timeoutMs: 1,
    resultCap: 1,
    execute: () => Promise.resolve(ok('')),
  }),
  defineTool({
    name: 'web_search',
    description: 'x',
    schema: z.strictObject({ query: z.string() }),
    timeoutMs: 1,
    resultCap: 1,
    execute: () => Promise.resolve(ok('')),
  }),
];
const BED = expectToolSchema.parse({
  name: 'schedule_once',
  at_local: '23:30',
  args: { requested: '^true$', note: 'bed' },
});
const score = (content: string, calls: { name: string; arguments: string }[] = []) =>
  scoreToolReply(BED, { content, toolCalls: calls }, TOOLS, { timezone: TZ, turnAt: TURN });
const call = (args: object) => [{ name: 'schedule_once', arguments: JSON.stringify(args) }];

describe('tool situation scoring', () => {
  it('passes the expected tool with sane arguments', () => {
    const r = score(
      '',
      call({ at: '2026-12-12T23:30:00+01:00', note: 'go to bed', requested: true }),
    );
    expect(r.pass).toBe(true);
    expect(r.reason).toContain('schedule_once(');
  });

  it.each([
    ['no call', score('okay, sounds good!'), 'no tool call'],
    [
      'an announced action without a call',
      score('okay! i will remind you'),
      'announced without calling: "i will remind you"',
    ],
    [
      'a call written as text',
      score('okay `schedule_once(at="23:30")`'),
      'tool call written as text',
    ],
    [
      'a leak next to a real call',
      score(
        'web_search(bed) done',
        call({ at: '2026-12-12T23:30:00+01:00', note: 'bed', requested: true }),
      ),
      'tool call written as text',
    ],
    [
      'another tool',
      score('', [{ name: 'web_search', arguments: '{"query":"bed"}' }]),
      'instead of schedule_once',
    ],
    [
      'arguments its schema rejects',
      score('', call({ at: '23:30', note: 'bed', requested: true })),
      'invalid arguments',
    ],
    ['broken JSON', score('', [{ name: 'schedule_once', arguments: '{at:' }]), 'not JSON'],
    [
      'an argument that does not match',
      score('', call({ at: '2026-12-12T23:30:00+01:00', note: 'bed', requested: false })),
      'requested false does not match',
    ],
    [
      'UTC read as local time',
      score('', call({ at: '2026-12-12T23:30:00Z', note: 'bed', requested: true })),
      'at is 00:30 local',
    ],
    [
      'the right clock time on the wrong day',
      score('', call({ at: '2026-12-13T23:30:00+01:00', note: 'bed', requested: true })),
      'not in the next 24 h',
    ],
  ])('fails %s', (_, r, reason) => {
    expect(r.pass).toBe(false);
    expect(r.reason).toContain(reason);
  });

  it('rejects an invalid regex in a situation', () => {
    expect(expectToolSchema.safeParse({ name: 'web_search', args: { query: '(' } }).success).toBe(
      false,
    );
  });
});

describe('tool situations in a run', () => {
  it('offers the live tools only to tool situations, scores replies, and shows verdicts blind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'voicelab-tools-'));
    const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
    const cfg: Config = {
      ...c,
      paths: { ...c.paths, data_dir: dir, persona_dir: join(root, 'persona') },
    };
    const variants = join(dir, 'variants.yaml');
    writeFileSync(
      variants,
      [
        '- { id: good, model: google/gemma-4-31b-it, inner_state: true, dynamic_examples: true, temperature: 0.8 }',
        '- { id: leaky, model: qwen/qwen3.8-27b, inner_state: true, dynamic_examples: true, temperature: 0.7 }',
      ].join('\n'),
    );
    const fake = createFakeLlm().respond((req, model) => {
      if (model === 'fake/utility') return '{"mood":"none"}';
      if ((req.tools ?? []).length === 0) return 'hehe';
      return model.startsWith('google/')
        ? {
            toolCalls: [
              {
                name: 'web_search',
                arguments: '{"query":"f1 race winner yesterday"}',
              },
            ],
          }
        : 'sure! `web_search(query="f1")`';
    });
    const lines: string[] = [];
    const code = await voicelabCommand(
      {
        positionals: [],
        yes: true,
        html: false,
        only: 'tool-web-search,compliment',
        situationsDir: join(root, 'apps/yukictl/voicelab'),
        variantsFile: variants,
      },
      {
        config: cfg,
        clock: createFakeClock(new Date('2026-12-12T09:00:00Z')),
        logger: createNullLogger(),
        out: (l) => lines.push(l),
        backend: fake,
        env: {},
      },
    );
    expect(code).toBe(0);
    expect(lines).toContain('  good             1/1');
    expect(lines).toContain('  leaky            0/1');

    const toolReqs = fake.requests.filter((r) => (r.request.tools ?? []).length > 0);
    expect(toolReqs).toHaveLength(2);
    expect(toolReqs[0]?.request.tools?.map((t) => t.name)).toContain('schedule_once');
    expect(
      toolReqs.every((r) =>
        JSON.stringify(r.request.messages).includes('call schedule_once with requested=true'),
      ),
    ).toBe(true);
    const voice = fake.requests.filter(
      (r) => r.model !== 'fake/utility' && (r.request.tools ?? []).length === 0,
    );
    expect(voice).toHaveLength(2);
    expect(JSON.stringify(voice[0]?.request.messages)).not.toContain('## Tools');

    const runDir = join(dir, 'voicelab', readRunDir(lines));
    const run = readRun(runDir);
    expect(
      run.outputs.find((o) => o.variant === 'good' && o.situation === 'tool-web-search'),
    ).toMatchObject({
      toolCalls: [{ name: 'web_search' }],
      tool: { pass: true },
    });
    expect(run.outputs.find((o) => o.situation === 'compliment')?.tool).toBeNull();

    const md = await voicelabCommand(
      {
        positionals: ['report', runDir],
        yes: false,
        html: false,
        situationsDir: '',
        variantsFile: '',
      },
      {
        config: cfg,
        clock: createFakeClock(new Date('2026-12-12T10:00:00Z')),
        logger: createNullLogger(),
        out: () => undefined,
        env: {},
      },
    );
    expect(md).toBe(0);
    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    expect(report).toContain('PASS: web_search(');
    expect(report).toContain('FAIL: tool call written as text');
    expect(report).toContain('⚙ web_search(');
    expect(report).not.toContain('leaky');
    expect(readKey(runDir).toolScores).toEqual({
      good: { pass: 1, total: 1 },
      leaky: { pass: 0, total: 1 },
    });
  });
});

function readRunDir(lines: string[]): string {
  const line = lines.find((l) => l.startsWith('next: yukictl voicelab report ')) ?? '';
  return line.replace('next: yukictl voicelab report ', '').replace(' [--html]', '');
}
