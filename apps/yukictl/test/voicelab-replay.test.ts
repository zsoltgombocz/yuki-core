import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  loadConfig,
  unwrap,
  type Config,
} from '@yuki/kernel';
import { createFakeLlm } from '@yuki/llm';
import {
  createMemoryRepository,
  createMessageRepository,
  createSessionRepository,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { createTaint } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { voicelabCommand } from '../src/voicelab/cli.js';
import type { Situation } from '../src/voicelab/spec.js';

const root = resolve(import.meta.dirname, '../../..');
const OWNER = 'discord:1000000000000000001';
const LANE = 'discord:dm:1000000000000000001';

function config(dataDir: string): Config {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  return { ...c, paths: { ...c.paths, data_dir: dataDir, persona_dir: join(root, 'persona') } };
}

/** A live database with one owner DM day (times are Budapest local, UTC+1). */
function liveDay(): string {
  const dir = mkdtempSync(join(tmpdir(), 'voicelab-replay-'));
  const clock = createFakeClock('2026-12-15T13:00:00Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const messages = createMessageRepository(db, { clock, ids });
  const memories = createMemoryRepository(db, { clock, ids });
  const sessions = createSessionRepository(db, { clock, ids, timezone: 'Europe/Budapest' });
  const dm = privateTo(OWNER);
  const at = (local: string) => {
    clock.set(`2026-12-15T${local}:00+01:00`);
  };
  const say = (role: 'user' | 'yuki', text: string, eventIds: string[]) =>
    messages.append({
      sessionId: sessions.current(LANE).id,
      role,
      channel: LANE,
      text,
      visibility: dm,
      eventIds,
      ...(role === 'user' ? { personId: OWNER } : {}),
    });
  at('14:00');
  unwrap(memories.write({ kind: 'today', content: 'read about comets' }, createTaint(dm)));
  unwrap(
    memories.write(
      { kind: 'person_fact', personId: OWNER, content: 'Morgan likes pizza' },
      createTaint(dm),
    ),
  );
  at('15:30');
  say('user', 'earlier, before the span', ['e0']);
  at('15:41');
  say('user', 'home now', ['e1']);
  say('user', 'what a day', ['e2']);
  at('15:42');
  say('yuki', 'welcome back!', ['e1', 'e2']);
  at('16:30');
  say('yuki', 'how was dinner?', ['proactive-1']);
  at('17:00');
  say('user', 'good! pizza', ['e3']);
  at('17:01');
  say('yuki', 'yum', ['e3']);
  at('18:00');
  unwrap(
    memories.write(
      { kind: 'person_fact', personId: OWNER, content: 'Morgan has a cat' },
      createTaint(dm),
    ),
  );
  at('21:00');
  say('user', 'after the span', ['e4']);
  db.close();
  return dir;
}

async function cli(
  args: Partial<Parameters<typeof voicelabCommand>[0]>,
  cfg: Config,
  fake = createFakeLlm({ defaultReply: '[mood: happy]\nnice, how was it?' }),
) {
  const lines: string[] = [];
  const code = await voicelabCommand(
    {
      positionals: [],
      yes: false,
      html: false,
      situationsDir: join(root, 'apps/yukictl/voicelab'),
      variantsFile: join(import.meta.dirname, 'fixtures/variants.yaml'),
      ...args,
    },
    {
      config: cfg,
      clock: createFakeClock('2026-12-17T10:00:00Z'),
      logger: createNullLogger(),
      out: (l) => lines.push(l),
      backend: fake,
      env: {},
    },
  );
  return { code, lines, fake };
}

describe('voicelab replay of a real conversation (owner only)', () => {
  it('each run of owner messages is a turn with the real history before it, and no later knowledge', async () => {
    const dir = liveDay();
    const cfg = config(dir);
    const r = await cli(
      { positionals: ['replay'], from: '2026-12-15 15:40', to: '2026-12-15 20:16' },
      cfg,
    );
    expect(r.code).toBe(0);
    const replays = join(dir, 'voicelab', 'replays');
    const [file] = readdirSync(replays);
    const path = join(replays, file ?? '');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const situations = parse(readFileSync(path, 'utf8')) as Situation[];
    expect(situations.map((s) => [s.id, s.time, s.date, s.turn])).toEqual([
      ['replay-1541-1', '15:41', '2026-12-15', 'home now\nwhat a day'],
      ['replay-1700-2', '17:00', '2026-12-15', 'good! pizza'],
    ]);
    const [first, second] = situations;
    expect(first?.history).toEqual([{ user: 'earlier, before the span', at: '15:30' }]);
    expect(first?.reference).toBe('welcome back!');
    expect(first?.today).toEqual(['14:00 read about comets']);
    // Her 16:30 message answered nothing: an outreach. The 18:00 fact is later: not given.
    expect(second?.history.slice(-2)).toEqual([
      { yuki: 'welcome back!', at: '15:42' },
      { yuki: 'how was dinner?', at: '16:30', outreach: true },
    ]);
    expect(second?.person_facts).toEqual(['Morgan likes pizza']);
    expect(second?.reference).toBe('yum');
    expect(JSON.stringify(situations)).not.toContain('after the span');
  });

  it('runs like any situations, with per-variant metrics and the reference in the blind report', async () => {
    const dir = liveDay();
    const cfg = config(dir);
    await cli({ positionals: ['replay'], from: '2026-12-15 15:40', to: '2026-12-15 20:16' }, cfg);
    const variants = join(dir, 'variants.yaml');
    writeFileSync(
      variants,
      '- { id: a, model: fake/chat, inner_state: true, dynamic_examples: true, temperature: 0.8 }\n- { id: b, model: fake/chat-b, inner_state: true, dynamic_examples: true, temperature: 0.8 }\n',
    );
    const fake = createFakeLlm({ defaultReply: '[mood: happy]\nnice, how was it?' }).respond(
      (_req, model) =>
        model === 'fake/utility'
          ? '{"asks_about_person": true, "new_topic": false}'
          : model === 'fake/chat-b'
            ? '[mood: calm]\nok. did you know comets have tails?'
            : undefined,
    );
    const run = await cli(
      {
        yes: true,
        metrics: true,
        situationsDir: join(dir, 'voicelab', 'replays'),
        variantsFile: variants,
      },
      cfg,
      fake,
    );
    expect(run.code).toBe(0);
    const stamp = readdirSync(join(dir, 'voicelab')).find((d) => d !== 'replays') ?? '';
    const runDir = join(dir, 'voicelab', stamp);
    const metrics = JSON.parse(readFileSync(join(runDir, 'metrics.json'), 'utf8')) as {
      variants: { variant: string; replies: number; avgChars: number; askShare: number }[];
    };
    expect(metrics.variants.map((v) => [v.variant, v.replies, v.askShare])).toEqual([
      ['a', 2, 1],
      ['b', 2, 1],
    ]);
    expect(metrics.variants[0]?.avgChars).toBe('nice, how was it?'.length);
    expect(run.lines.join('\n')).toContain('asks about them');
    const report = await cli({ positionals: ['report', runDir] }, cfg);
    expect(report.code).toBe(0);
    const blind = JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8')) as {
      situations: { reference: string | null; cells: { label: string }[] }[];
    };
    expect(blind.situations[0]?.reference).toBe('welcome back!');
    expect(blind.situations[0]?.cells.map((c) => c.label).sort()).toEqual(['A', 'B']);
    expect(JSON.stringify(blind)).not.toMatch(/"variant"|fake\/chat/);
  });

  it('refuses a malformed span', async () => {
    const dir = liveDay();
    const r = await cli({ positionals: ['replay'], from: '15:40', to: '20:16' }, config(dir));
    expect(r.code).toBe(2);
    expect(r.lines.join('\n')).toContain('usage: yukictl voicelab replay');
  });
});

describe('voicelab job (a web request run as yuki)', () => {
  const variantsFile = (dir: string) => {
    const f = join(dir, 'variants.yaml');
    writeFileSync(
      f,
      '- { id: a, model: fake/chat, inner_state: true, dynamic_examples: true, temperature: 0.8 }\n',
    );
    return f;
  };
  const request = (dir: string, extra: Record<string, unknown>) => {
    const f = join(dir, 'request.json');
    writeFileSync(
      f,
      JSON.stringify({
        mode: 'estimate',
        from: '2026-12-15 15:40',
        to: '2026-12-15 20:16',
        variants: ['a'],
        samples: 1,
        maxUsd: 1,
        ...extra,
      }),
    );
    return f;
  };
  const job = (dir: string) =>
    JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as Record<string, unknown>;

  it('estimates, then runs with metrics and the blind report; a run above the cap is refused', async () => {
    const dir = liveDay();
    const cfg = config(dir);
    const out = mkdtempSync(join(tmpdir(), 'voicelab-job-'));
    const est = await cli(
      { positionals: ['job'], request: request(out, {}), out, variantsFile: variantsFile(dir) },
      cfg,
    );
    expect(est.code).toBe(0);
    expect(job(out)).toMatchObject({
      status: 'done',
      mode: 'estimate',
      turns: 2,
      estimate: { calls: 2 },
    });

    const fake = createFakeLlm({ defaultReply: '[mood: happy]\nnice, how was it?' }).respond(
      (_req, model) =>
        model === 'fake/utility' ? '{"asks_about_person": true, "new_topic": false}' : undefined,
    );
    const ran = await cli(
      {
        positionals: ['job'],
        request: request(out, { mode: 'run' }),
        out,
        variantsFile: variantsFile(dir),
      },
      cfg,
      fake,
    );
    expect(ran.code).toBe(0);
    const done = job(out) as { status: string; run: string };
    expect(done).toMatchObject({ status: 'done', mode: 'run', turns: 2 });
    const runDir = join(dir, 'voicelab', done.run);
    for (const f of ['report.json', 'key.json', 'metrics.json', 'report.html'])
      expect(statSync(join(runDir, f)).isFile()).toBe(true);

    const pricey: Config = {
      ...cfg,
      llm: { ...cfg.llm, prices: { 'fake/chat': { input_per_mtok: 5000, output_per_mtok: 5000 } } },
    };
    const over = await cli(
      {
        positionals: ['job'],
        request: request(out, { mode: 'run', maxUsd: 0.01 }),
        out,
        variantsFile: variantsFile(dir),
      },
      pricey,
    );
    expect(over.code).toBe(1);
    expect(job(out)).toMatchObject({ status: 'failed', code: 'over_budget' });
  });

  it('uses a persona directory root prepared, and refuses an unknown variant', async () => {
    const dir = liveDay();
    const cfg = config(dir);
    const out = mkdtempSync(join(tmpdir(), 'voicelab-job-'));
    const bad = await cli(
      {
        positionals: ['job'],
        request: request(out, { variants: ['nope'] }),
        out,
        variantsFile: variantsFile(dir),
      },
      cfg,
    );
    expect(bad.code).toBe(1);
    expect(job(out)).toMatchObject({ status: 'failed', code: 'unknown_variant' });
    const missing = await cli(
      {
        positionals: ['job'],
        request: request(out, { personaDir: join(out, 'no-such-persona') }),
        out,
        variantsFile: variantsFile(dir),
      },
      cfg,
    );
    expect(missing.code).toBe(1);
    expect(job(out)).toMatchObject({ status: 'failed', code: 'persona' });
  });
});
