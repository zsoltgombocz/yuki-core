import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeClock, loadConfig, unwrap, type Config } from '@yuki/kernel';
import { createFakeLlm } from '@yuki/llm';
import { PUBLIC, migrate, openDatabase, type Db } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { mindLabelsCommand } from '../src/mind-labels.js';

const root = resolve(import.meta.dirname, '../../..');

/** A message's text (content parts as JSON). */
const textOf = (m: { content: unknown } | undefined): string =>
  typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');

function setup(nodes: number) {
  const c = unwrap(loadConfig(join(root, 'config/dev.yaml'), { env: {} })).config;
  const dir = mkdtempSync(join(tmpdir(), 'yukictl-labels-'));
  const cfg: Config = { ...c, paths: { ...c.paths, data_dir: dir } };
  const clock = createFakeClock('2027-01-01T12:00:00.000Z');
  const db = openDatabase(join(dir, 'yuki.db'));
  unwrap(migrate(db, { clock }));
  for (let i = 0; i < nodes; i++) {
    const at = `2027-01-01T10:${String(i).padStart(2, '0')}:00.000Z`;
    db.prepare(
      `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id,
         created_at, updated_at, last_touched_at, phase, due_at)
       VALUES (?, 'curiosity', ?, '', 'open', NULL, '{}', ?, 'own_thought', NULL, NULL, ?, ?, ?, 'active', NULL)`,
    ).run(`N${String(i)}`, `Question number ${String(i)}`, JSON.stringify(PUBLIC), at, at, at);
  }
  db.close();
  const lines: string[] = [];
  return { cfg, clock, dir, lines, out: (l: string) => lines.push(l) };
}

/** A backend that names every item of a request "Topic <its place in the batch>". */
function namingBackend() {
  return createFakeLlm().respond((req) => {
    const text = textOf(req.messages.at(-1));
    const ids = [...text.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1] ?? '');
    return JSON.stringify({ labels: ids.map((id) => ({ id, label: `Topic ${id}` })) });
  });
}

const open = (dir: string): Db => openDatabase(join(dir, 'yuki.db'));

describe('yukictl mind labels', () => {
  it('status counts and estimates without calling a model', async () => {
    const s = setup(3);
    const backend = namingBackend();
    const code = await mindLabelsCommand(
      s.cfg,
      'status',
      { dryRun: false, json: true },
      { clock: s.clock, out: s.out, env: {}, configFile: 'x', backend },
    );
    expect(code).toBe(0);
    expect(JSON.parse(s.lines[0] ?? '{}')).toMatchObject({
      shown: 3,
      labelled: 0,
      pending: 3,
      wouldLabel: 3,
    });
    expect(backend.requests).toHaveLength(0);
  });

  it('fill labels through the guarded client, records each call, and resumes', async () => {
    const s = setup(5);
    const backend = namingBackend();
    const deps = { clock: s.clock, out: s.out, env: {}, configFile: 'x', backend };
    expect(
      await mindLabelsCommand(s.cfg, 'fill', { limit: 3, dryRun: false, json: true }, deps),
    ).toBe(0);
    expect(JSON.parse(s.lines.at(-1) ?? '{}')).toMatchObject({ labelled: 3, left: 2 });
    expect(await mindLabelsCommand(s.cfg, 'fill', { dryRun: false, json: true }, deps)).toBe(0);
    expect(JSON.parse(s.lines.at(-1) ?? '{}')).toMatchObject({ labelled: 2, left: 0 });
    const db = open(s.dir);
    const calls = db
      .prepare<[], { n: number }>(
        "SELECT COUNT(*) AS n FROM llm_calls WHERE purpose = 'mind_labels'",
      )
      .get();
    expect(calls?.n).toBe(2);
    expect(
      db.prepare<[], { l: string }>("SELECT short_label AS l FROM mind_nodes WHERE id = 'N0'").get()
        ?.l,
    ).toMatch(/^Topic \d+$/);
    db.close();
    expect(await mindLabelsCommand(s.cfg, 'fill', { dryRun: false, json: false }, deps)).toBe(0);
    expect(s.lines.at(-1)).toBe('nothing to label');
  });

  it('dry-run only estimates', async () => {
    const s = setup(2);
    const backend = namingBackend();
    await mindLabelsCommand(
      s.cfg,
      'fill',
      { dryRun: true, json: false },
      { clock: s.clock, out: s.out, env: {}, configFile: 'x', backend },
    );
    expect(backend.requests).toHaveLength(0);
    expect(s.lines.join('\n')).toContain('fill would label 2');
  });

  it('stops cleanly when the daily budget is spent', async () => {
    const s = setup(2);
    const db = open(s.dir);
    // Today's spend already at the limit: the guard refuses the call.
    db.prepare(
      `INSERT INTO llm_calls (id, run_id, role, model, purpose, attempt, input_tokens, cached_tokens, output_tokens,
         cost_usd, latency_ms, outcome, error, ts, ts_ms, inner_life)
       VALUES ('C1', NULL, 'chat', 'x', 'reply', 1, 0, 0, 0, ?, 0, 'ok', NULL, ?, ?, 0)`,
    ).run(
      s.cfg.llm.budget.daily_usd * 2,
      '2027-01-01T11:00:00.000Z',
      Date.parse('2027-01-01T11:00:00.000Z'),
    );
    db.close();
    const backend = namingBackend();
    const cfg: Config = {
      ...s.cfg,
      llm: { ...s.cfg.llm, budget: { ...s.cfg.llm.budget, on_exceeded: 'stop' } },
    };
    const code = await mindLabelsCommand(
      cfg,
      'fill',
      { dryRun: false, json: false },
      { clock: s.clock, out: s.out, env: {}, configFile: 'x', backend },
    );
    expect(code).toBe(0);
    expect(s.lines.join('\n')).toContain('the daily budget is used up');
    expect(backend.requests).toHaveLength(0);
  });

  it('without the model key and not root, says how to run it', async () => {
    const s = setup(1);
    const code = await mindLabelsCommand(
      { ...s.cfg, llm: { ...s.cfg.llm, provider: 'openrouter' } },
      'fill',
      { dryRun: false, json: false },
      { clock: s.clock, out: s.out, env: {}, configFile: 'x', isRoot: false },
    );
    expect(code).toBe(1);
    expect(s.lines.at(-1)).toContain('sudo yukictl mind labels fill');
  });
});
