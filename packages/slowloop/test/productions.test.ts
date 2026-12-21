import { createFakeClock, createIdGenerator, createNullLogger, ok, unwrap } from '@yuki/kernel';
import type { CallOptions, LlmProvider } from '@yuki/llm';
import {
  PUBLIC,
  createMindRepository,
  createProductionRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createProductionWorker, type BackgroundRun, type ProductionNotice } from '../src/index.js';

const RESEARCH = JSON.stringify({
  findings: 'Anemones sting with nematocysts; tide pools refill twice a day.',
  sources: [
    { url: 'https://example.org/anemones', title: 'Anemones', note: 'anemones sting' },
    { url: 'https://example.org/tides', title: 'Tides', note: 'two tides a day' },
  ],
});
const script = (lines: { text: string; mark: string; sources?: string[] }[]) =>
  JSON.stringify({
    workingTitle: 'What lives in a tide pool',
    format: 'Field notes',
    coreIdea: 'Tiny worlds refill twice a day.',
    takeaway: 'Look closer at low tide.',
    lines: lines.map((l) => ({ sources: [], ...l })),
    scenes: [{ lines: [0], performance: 'curious', visual: 'character only', assets: [] }],
    onScreenText: ['Low tide!'],
    captions: 'Tide pools are tiny worlds.',
  });
const GOOD = script([
  { text: 'Anemones sting with tiny harpoons.', mark: 'fact', sources: ['S1'] },
  { text: 'Honestly, rude.', mark: 'joke' },
]);
const PRIVATE_DM = 'Morgan told me her sister is moving to Lisbon next spring quietly';

function setup(
  opts: { scripts?: string[]; verdict?: string; topic?: string; maxUsd?: number } = {},
) {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const mind = createMindRepository(db, { clock, ids });
  const productions = createProductionRepository(db, { clock, ids });
  const scripts = [...(opts.scripts ?? [GOOD])];
  const runs: Parameters<BackgroundRun>[0][] = [];
  const run: BackgroundRun = (input) => {
    runs.push(input);
    const reply = input.job === 'production_research' ? RESEARCH : (scripts.shift() ?? GOOD);
    return Promise.resolve({
      runId: `R${String(runs.length)}`,
      outcome: 'ok',
      reply: `Done.\n${reply}`,
      toolCalls: [],
      taint: PUBLIC,
    });
  };
  const calls: string[] = [];
  const llm: LlmProvider = {
    complete: (_req, o: CallOptions) => {
      calls.push(o.purpose);
      const content =
        o.purpose === 'production_fact_check'
          ? JSON.stringify({
              lines: [{ line: 0, verdict: opts.verdict ?? 'supported', reason: 'ok' }],
            })
          : JSON.stringify(opts.topic ? { ok: false, category: opts.topic } : { ok: true });
      return Promise.resolve(
        ok({
          content,
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          model: 'fake',
          latencyMs: 0,
          finishReason: 'stop' as const,
        }),
      );
    },
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    }),
  };
  const config = {
    productions: {
      enabled: true,
      max_usd: opts.maxUsd ?? 2,
      max_self_revisions: 2,
      check_minutes: 10,
    },
    content_filter: {
      blocklist_file: '/nonexistent',
      avoid_topics: [{ topic: 'party politics', keywords: [] }],
      profiles: { video: { platform_rules: ['hate or harassment'] } },
    },
  };
  const notices: ProductionNotice[] = [];
  const worker = createProductionWorker({
    productions,
    mind,
    llm,
    run,
    checks: {
      // The shared filter with the video profile: a blocklist word and the topic verdict of this test.
      content: (t: string) => {
        const hits: { layer: 'blocklist' | 'topic'; category: string }[] = [];
        if (/\bgrobnak\b/i.test(t)) hits.push({ layer: 'blocklist', category: 'slur' });
        if (opts.topic) hits.push({ layer: 'topic', category: opts.topic });
        return Promise.resolve(
          hits.length === 0
            ? { ok: true as const, unchecked: false }
            : { ok: false as const, hits, unchecked: false },
        );
      },
      privateText: (t) => t.includes('sister is moving to Lisbon'),
    },
    config: { productions: config.productions },
    formats: () => undefined,
    clock,
    ids,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  const project = (visibility = PUBLIC) =>
    unwrap(
      mind.createNode(
        {
          type: 'project',
          title: 'Tide pool guide',
          body: 'a short guide',
          status: 'active',
          data: { goal: 'a short guide to tide pools' },
          origin: 'own_thought',
        },
        createTaint(visibility),
      ),
    ).id;
  /** An accepted idea the owner has started. */
  const accept = (projectId: string) => {
    const id = unwrap(
      productions.create({
        projectId,
        title: 'Tide pool guide',
        pitch: 'Ten weird creatures.',
        origin: {},
      }),
    ).id;
    unwrap(productions.move(id, 'researching', { actor: 'owner', reason: 'started' }));
    return id;
  };
  const steps = async (n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      clock.advance(60_000);
      out.push(await worker.step());
    }
    return out;
  };
  return {
    db,
    productions,
    runs,
    calls,
    notices,
    worker,
    project,
    accept,
    steps,
  };
}

describe('the production worker', () => {
  it('takes an accepted idea through research, a script and the checks to the owner review, public only', async () => {
    const s = setup();
    const id = s.accept(s.project());
    const out = await s.steps(3);
    expect(out[0]).toContain('researched (2 sources)');
    expect(out.at(-1)).toContain('ready for review');
    const p = s.productions.get(id);
    expect(p?.state).toBe('script_review');
    expect(p?.sources.map((x) => x.id)).toEqual(['S1', 'S2']);
    const rev = s.productions.revisions(id).at(-1);
    expect(rev?.package.sources.map((x) => x.url)).toEqual([
      'https://example.org/anemones',
      'https://example.org/tides',
    ]);
    expect(rev?.check?.lines).toEqual([{ line: 0, verdict: 'supported', reason: 'ok' }]);
    expect(rev?.filter).toEqual({ ok: true, hits: [], unchecked: false });
    // Every run is public and about nobody; research has search and fetch only.
    expect(s.runs.every((r) => r.audience.kind === 'public' && r.person === undefined)).toBe(true);
    expect(s.runs[0]?.onlyTools).toEqual(['web_search', 'web_fetch']);
    expect(s.runs[1]).toMatchObject({ job: 'production_script', noTools: true });
    // The owner's start is the first move (no notice from the worker); then hers.
    expect(s.notices.map((n) => n.to)).toEqual(['scripting', 'fact_check', 'script_review']);
    expect(await s.worker.step()).toBe('nothing to do');
  });

  it('an unsupported or unsourced fact line blocks the review until she revises it', async () => {
    const s = setup({
      scripts: [script([{ text: 'Anemones are 900 million years old.', mark: 'fact' }]), GOOD],
    });
    const id = s.accept(s.project());
    await s.steps(3);
    expect(s.productions.get(id)?.state).toBe('revising');
    expect(s.productions.revisions(id)[0]?.check?.lines).toEqual([
      { line: 0, verdict: 'unsupported', reason: 'no source' },
    ]);
    // The rewrite is told what was wrong.
    await s.steps(2);
    expect(s.runs.at(-1)?.instruction).toContain(
      'Line 0 is marked fact but its sources do not support it',
    );
    expect(s.productions.get(id)?.state).toBe('script_review');
    expect(s.productions.get(id)?.revision).toBe(2);
  });

  it('private text from a DM never reaches the review: the guard sends it back, and it fails after the limit', async () => {
    const leak = script([{ text: PRIVATE_DM, mark: 'joke' }]);
    const s = setup({ scripts: [leak, leak, leak] });
    const id = s.accept(s.project());
    await s.steps(8);
    const p = s.productions.get(id);
    expect(p?.state).toBe('failed');
    expect(p?.failure).toContain('private: private_text');
    expect(s.notices.some((n) => n.to === 'script_review')).toBe(false);
    expect(
      s.productions.revisions(id).every((r) => r.filter?.hits.some((h) => h.layer === 'private')),
    ).toBe(true);
  });

  it('the blocklist and the topic check record categories only', async () => {
    const s = setup({
      scripts: [script([{ text: 'What a grobnak.', mark: 'joke' }])],
      topic: 'avoid_topic:0',
    });
    const id = s.accept(s.project());
    await s.steps(4);
    expect(s.productions.revisions(id)[0]?.filter?.hits).toEqual([
      { layer: 'blocklist', category: 'slur' },
      { layer: 'topic', category: 'avoid_topic:0' },
    ]);
    expect(JSON.stringify(s.productions.events(id))).not.toContain('grobnak');
  });

  it('an accepted idea waits for the owner to start it', async () => {
    const s = setup();
    const waiting = unwrap(
      s.productions.create({ projectId: s.project(), title: 't', pitch: 'p', origin: {} }),
    ).id;
    expect(await s.worker.step()).toBe('nothing to do');
    expect(s.productions.get(waiting)?.state).toBe('idea_accepted');
    expect(s.runs).toEqual([]);
  });

  it('a private project fails at once; the spend cap stops it', async () => {
    const s = setup({ maxUsd: 0.5 });
    const priv = s.accept(s.project(privateTo('discord:1')));
    await s.steps(1);
    expect(s.productions.get(priv)).toMatchObject({
      state: 'failed',
      failure: 'the project is not public',
    });
    expect(s.runs).toHaveLength(0);
    const id = s.accept(s.project());
    await s.steps(1);
    s.db
      .prepare(
        "INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, outcome, ts, ts_ms) VALUES ('c', 'R1', 'background', 'm', 'x', 0.6, 'ok', '2026-12-21T10:00:00Z', 0)",
      )
      .run();
    await s.steps(1);
    expect(s.productions.get(id)?.failure).toContain('spend cap reached');
  });
});
