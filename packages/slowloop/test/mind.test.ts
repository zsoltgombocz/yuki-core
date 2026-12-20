import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  ok,
  unwrap,
  type Config,
} from '@yuki/kernel';
import type { LlmProvider, LlmRequest } from '@yuki/llm';
import {
  PUBLIC,
  createJobRepository,
  createMemoryRepository,
  createMindRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  type Audience,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  MIND_JOB,
  researchingNode,
  createMindLoop,
  pickResearch,
  wantsDiscovery,
  type BackgroundRun,
  type MindNotice,
} from '../src/index.js';

const MORGAN = 'discord:1';

const MIND: Config['mind'] = {
  enabled: true,
  inner_state: false,
  tick_minutes: 20,
  foreground_minutes: 15,
  foreground_tick_minutes: 0,
  tick: { curiosities: 5, recent_thoughts: 5, daily_usd: 0.2, max_per_day: 60 },
  itch: { decay_per_day: 0.93 },
  curiosities: { max_open: 40 },
  research: { itch_threshold: 0.6, extra_per_day: 3, discovery_share: 0.2 },
  boredom: { drop_after: 3, max_topic_share: 0.4 },
  thoughts: { keep_days: 90 },
};

type Opts = {
  answers?: string[];
  quiet?: boolean;
  foreground?: boolean;
  spent?: number;
  conversations?: { person: { id: string; name: string }; lastAt: string }[];
  research?: string;
  mind?: Partial<Config['mind']>;
};

function setup(opts: Opts = {}) {
  const clock = createFakeClock('2026-12-20T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const ids = createIdGenerator({ clock });
  const mind = createMindRepository(db, { clock, ids });
  const memories = createMemoryRepository(db, { clock, ids });
  const jobs = createJobRepository(db, { clock });
  const answers = [...(opts.answers ?? [])];
  const prompts: LlmRequest[] = [];
  const llm: LlmProvider = {
    complete: (req) => {
      prompts.push(req);
      return Promise.resolve(
        ok({
          content: answers.shift() ?? '{"thought": "quiet"}',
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
  const runs: Parameters<BackgroundRun>[0][] = [];
  /** The curiosity the job state names while each run is in flight. */
  const during: (string | null)[] = [];
  const notices: MindNotice[] = [];
  const today: { text: string; audience: Audience }[] = [];
  const loop = createMindLoop({
    config: { timezone: 'Europe/Budapest', mind: { ...MIND, ...opts.mind } },
    mind,
    memories,
    llm,
    jobs,
    run: (input) => {
      runs.push(input);
      during.push(researchingNode(jobs.get(MIND_JOB)?.state));
      return Promise.resolve({
        runId: 'R1',
        outcome: 'replied',
        reply: opts.research ?? '{"today": "read", "research": {"outcome": "no_progress"}}',
        toolCalls: [{ name: 'web_fetch', ok: true }],
        taint: input.audience,
      });
    },
    inQuietHours: () => opts.quiet === true,
    foreground: () => opts.foreground === true,
    tickSpendToday: () => opts.spent ?? 0,
    mood: () => 'curious',
    conversations: () => opts.conversations ?? [],
    gist: () => 'Morgan: my exam system grades by vibes',
    nameOf: () => 'Morgan',
    writeToday: (text, audience) => today.push({ text, audience }),
    notify: (n) => notices.push(n),
    clock,
    logger: createNullLogger(),
  });
  const curiosity = (title: string, score: number, audience: Audience = PUBLIC) =>
    unwrap(
      mind.createNode(
        {
          type: 'curiosity',
          title,
          body: title,
          status: 'open',
          score,
          data: { question: title },
          origin: 'own_thought',
        },
        createTaint(audience),
      ),
    ).id;
  return {
    during,
    clock,
    db,
    mind,
    memories,
    jobs,
    loop,
    prompts,
    runs,
    notices,
    today,
    curiosity,
    answers,
  };
}

describe('thought ticks', () => {
  it('write a thought, adjust itch within ±0.3, ignore unknown ids and add a question of her own', async () => {
    const s = setup();
    const id = s.curiosity('Why do cats purr?', 0.3);
    s.answers.push(
      JSON.stringify({
        thought: 'I keep wondering about purring.',
        itch: [
          { id, delta: 0.9, why: 'a video surprised me' },
          { id: 'unknown', delta: 0.2 },
        ],
        curiosity: { question: 'Do big cats purr too?', origin: 'own_thought' },
        research: null,
      }),
    );
    // At 0.6 it reaches the research threshold, so an extra run follows the tick.
    expect(await s.loop.tick()).toBe(`public tick, researched ${id}`);
    expect(s.prompts[0]?.messages[1]?.content).toContain('Why do cats purr?');
    expect(s.mind.recentThoughts(PUBLIC, 5)).toMatchObject([
      { text: 'I keep wondering about purring.', mood: 'curious', nodeIds: [id] },
    ]);
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.6, 5);
    expect(
      s.mind
        .list(PUBLIC)
        .map((n) => n.title)
        .sort(),
    ).toEqual(['Do big cats purr too?', 'Why do cats purr?']);
  });

  it('never tick in quiet hours, while a front is in the foreground, or past the caps (one notice)', async () => {
    expect(await setup({ quiet: true }).loop.tick()).toBe('quiet hours');
    expect(await setup({ foreground: true }).loop.tick()).toBe('foreground');
    const cost = setup({ spent: 0.25 });
    expect(await cost.loop.tick()).toBe('cap');
    expect(await cost.loop.tick()).toBe('cap');
    expect(cost.notices).toEqual([{ type: 'mind_tick_cap', reason: 'cost', count: 0 }]);
    const count = setup({ mind: { tick: { ...MIND.tick, max_per_day: 1 } } });
    expect(await count.loop.tick()).toBe('public tick');
    expect(await count.loop.tick()).toBe('cap');
    expect(count.prompts).toHaveLength(1);
  });

  it('after a conversation ends, think privately with its gist; a public tick only sees counts', async () => {
    const s = setup({
      conversations: [
        { person: { id: MORGAN, name: 'Morgan' }, lastAt: '2026-12-20T09:30:00.000Z' },
      ],
      answers: [
        JSON.stringify({
          thought: 'Grading by vibes is a strange idea.',
          curiosity: { question: 'How do schools grade without numbers?', origin: 'conversation' },
        }),
        JSON.stringify({ thought: 'A quiet public thought.' }),
      ],
    });
    expect(await s.loop.tick()).toBe('after-conversation tick');
    expect(s.prompts[0]?.messages[1]?.content).toContain('grades by vibes');
    // Private to Morgan: nothing of it reaches a public read.
    expect(s.mind.recentThoughts(PUBLIC, 5)).toEqual([]);
    expect(s.mind.list(PUBLIC)).toEqual([]);
    expect(s.mind.list(privateTo(MORGAN))).toMatchObject([
      { title: 'How do schools grade without numbers?', personId: MORGAN, origin: 'conversation' },
    ]);
    s.clock.advance(20 * 60_000);
    expect(await s.loop.tick()).toBe('public tick');
    expect(s.prompts[1]?.messages[1]?.content).not.toContain('vibes');
    expect(s.prompts[1]?.messages[1]?.content).toContain('You talked with 1 person in DMs today');
  });

  it('a broken answer writes nothing', async () => {
    const s = setup({ answers: ['not json'] });
    expect(await s.loop.tick()).toMatch(/^failed/);
    expect(s.mind.recentThoughts(PUBLIC, 5)).toEqual([]);
  });

  it('a new day decays open curiosities', async () => {
    const s = setup();
    await s.loop.tick();
    const id = s.curiosity('Tides', 0.5);
    s.clock.advance(86_400_000);
    await s.loop.tick();
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.465, 3);
  });
});

describe('research', () => {
  it('an itchy question gets an extra run; answered drops the itch, follow-ups link back, a note joins', async () => {
    const s = setup({
      research:
        'done\n{"today": "read about tides", "research": {"outcome": "answered", "answer": "The moon pulls the water.", "follow_ups": ["Why two tides a day?"], "note": "tides.md"}}',
    });
    const id = s.curiosity('What causes tides?', 0.8);
    await s.loop.tick();
    expect(s.runs).toHaveLength(1);
    // A research run reads arbitrary pages on its own: search, fetch and notes only, no shell.
    expect(s.runs[0]).toMatchObject({
      job: 'research',
      origin: 'mind',
      audience: PUBLIC,
      onlyTools: ['web_search', 'web_fetch', 'notes_read', 'notes_write'],
    });
    expect(s.mind.get(id, PUBLIC)).toMatchObject({ status: 'answered', score: 0.1 });
    const follow = s.mind.list(PUBLIC, { statuses: ['open'] });
    expect(follow.map((n) => n.title)).toEqual(['Why two tides a day?']);
    expect(follow[0]?.data.topic).toBe(id);
    const edges = s.mind
      .edgesOf([id], PUBLIC)
      .map((e) => e.kind)
      .sort();
    expect(edges).toEqual(['answered_by', 'spawned_from']);
    expect(s.today).toEqual([{ text: 'read about tides [web_fetch]', audience: PUBLIC }]);
    expect(s.notices).toContainEqual(
      expect.objectContaining({ type: 'mind_research', outcome: 'answered' }),
    ); // While the run was in flight the job state named the curiosity; afterwards it is cleared.
    expect(s.during).toEqual([id]);
    expect(researchingNode(s.jobs.get(MIND_JOB)?.state)).toBeNull();
  });

  it('an answer that is only a file path is kept as the note, not as the answer', async () => {
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "progress", "answer": "research/agency-vs-tool.md"}}',
    });
    const id = s.curiosity('Agency or tool?', 0.8);
    await s.loop.tick();
    expect(s.mind.get(id, PUBLIC)?.data.answer).toBeUndefined();
    const notes = s.mind.list(PUBLIC, { types: ['note'] });
    expect(notes.map((n) => n.data.path)).toEqual(['research/agency-vs-tool.md']);
  });

  it('three runs without progress drop it as bored; a private question runs privately without notes', async () => {
    // The topic cap is lifted here (one question alone would hit it on its third run).
    const s = setup({ mind: { boredom: { drop_after: 3, max_topic_share: 1 } } });
    const id = s.curiosity('Unanswerable', 0.9);
    for (let i = 0; i < 3; i++) {
      s.clock.advance(20 * 60_000);
      await s.loop.tick();
    }
    expect(s.mind.get(id, PUBLIC)?.status).toBe('dropped');
    // Private questions are researched from the after-conversation tick's compartment.
    const q = setup({
      conversations: [
        { person: { id: MORGAN, name: 'Morgan' }, lastAt: '2026-12-20T09:00:00.000Z' },
      ],
    });
    q.curiosity('Morgan exam system', 0.9, privateTo(MORGAN));
    await q.loop.tick();
    expect(q.runs[0]).toMatchObject({
      audience: privateTo(MORGAN),
      onlyTools: ['web_search', 'web_fetch', 'notes_read', 'notes_write'],
      excludeTools: ['notes_write'],
    });
  });

  it('no topic takes more than 40 % of the research of 48 hours; discovery keeps one in five', () => {
    const node = (id: string, score: number, topic?: string) => ({
      id,
      type: 'curiosity' as const,
      title: id,
      body: '',
      status: 'open',
      score,
      data: topic ? { topic } : {},
      visibility: PUBLIC,
      origin: 'reading' as const,
      personId: null,
      runId: null,
      createdAt: '',
      updatedAt: '',
      lastTouchedAt: '',
    });
    const now = Date.parse('2026-12-20T10:00:00Z');
    const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
    const log = [
      { at: at(1), node: 'a', topic: 'a' },
      { at: at(2), node: 'a2', topic: 'a' },
      { at: at(3), node: 'b', topic: 'b' },
    ];
    const cfg = { research: MIND.research, boredom: MIND.boredom };
    expect(pickResearch([node('a3', 0.9, 'a'), node('c', 0.7)], log, now, cfg)?.id).toBe('c');
    expect(pickResearch([node('a3', 0.9, 'a')], log, now, cfg)).toBeUndefined();
    expect(pickResearch([node('low', 0.5)], [], now, cfg)).toBeUndefined();
    expect(wantsDiscovery(['research', 'research', 'research', 'research'], true, 0.2)).toBe(true);
    expect(wantsDiscovery(['research', 'discovery', 'research', 'research'], true, 0.2)).toBe(
      false,
    );
    expect(wantsDiscovery([], false, 0.2)).toBe(true);
  });

  it('the heartbeat researches a ready question, or discovers and keeps the questions it raised', () => {
    const s = setup();
    const id = s.curiosity('Ready one', 0.9);
    const work = s.loop.chooseWork();
    expect(work).toMatchObject({ kind: 'research', node: { id } });
    expect(researchingNode(s.jobs.get(MIND_JOB)?.state)).toBe(id);
    s.loop.afterWork(
      work,
      { research: { outcome: 'progress', answer: 'some' } },
      {
        runId: 'H1',
        outcome: 'replied',
        toolCalls: [],
        taint: PUBLIC,
      },
    );
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.8, 5);
    expect(researchingNode(s.jobs.get(MIND_JOB)?.state)).toBeNull();
    const d = setup();
    const disc = d.loop.chooseWork();
    expect(disc.kind).toBe('discovery');
    d.loop.afterWork(
      disc,
      { curiosities: ['What is a sea butterfly?'] },
      {
        runId: 'H2',
        outcome: 'replied',
        toolCalls: [],
        taint: PUBLIC,
      },
    );
    expect(d.mind.list(PUBLIC).map((n) => n.title)).toEqual(['What is a sea butterfly?']);
    expect(d.jobs.get(MIND_JOB)?.state).toMatchObject({ work: ['discovery'] });
  });
});
