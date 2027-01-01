import {
  createFakeClock,
  createIdGenerator,
  createLogger,
  ok,
  unwrap,
  type Config,
} from '@yuki/kernel';
import type { LlmProvider, LlmRequest } from '@yuki/llm';
import {
  PUBLIC,
  createJobRepository,
  createContentRepository,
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
  createWebSlot,
  isAboutSelf,
  isQuestion,
  isMetaThought,
  offerResearch,
  pickResearch,
  repeatedThought,
  wantsDiscovery,
  type BackgroundRun,
  type MindNotice,
  type MenuItem,
  type TickScheduler,
  createContentIdeas,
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
  curiosities: { max_open: 40, self_share: 0.2 },
  research: {
    itch_threshold: 0.6,
    web_slots_per_day: 10,
    web_slots_per_hour: 1,
    discovery_share: 0.2,
  },
  opinion: { major_delta: 0.3 },
  projects: { max_active: 3 },
  cascade: { max_fanout: 5 },
  habits: { max_active: 12, max_share: 0.25 },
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
  /** The background run throws instead of answering. */
  runThrows?: boolean;
  /** Called while the background run is away (e.g. to change a node meanwhile). */
  duringRun?: (db: ReturnType<typeof openDatabase>) => void;
  mind?: Partial<Config['mind']>;
  scheduler?: TickScheduler;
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
  const logs: Record<string, unknown>[] = [];
  const logger = createLogger({
    level: 'debug',
    destination: {
      write: (line: string) => {
        logs.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  });
  const runs: Parameters<BackgroundRun>[0][] = [];
  /** The curiosity the job state names while each run is in flight. */
  const during: (string | null)[] = [];
  const notices: MindNotice[] = [];
  const today: { text: string; audience: Audience }[] = [];
  const webSlot = createWebSlot({
    jobs,
    clock,
    timezone: 'Europe/Budapest',
    quietAt: () => opts.quiet === true,
    perDay: opts.mind?.research?.web_slots_per_day ?? MIND.research.web_slots_per_day,
  });
  const loop = createMindLoop({
    config: { timezone: 'Europe/Budapest', mind: { ...MIND, ...opts.mind } },
    ...(opts.scheduler ? { scheduler: opts.scheduler } : {}),
    mind,
    memories,
    llm,
    jobs,
    webSlot,
    run: (input) => {
      runs.push(input);
      during.push(researchingNode(jobs.get(MIND_JOB)?.state));
      opts.duringRun?.(db);
      if (opts.runThrows === true) return Promise.reject(new Error('stopped'));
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
    contentIdeas: createContentIdeas({
      content: createContentRepository(db, { clock, ids }),
      mind,
      config: { ideas_per_day: 3, timezone: 'Europe/Budapest' },
      clock,
      notify: (n) => notices.push(n),
    }),
    clock,
    logger,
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
    logs,
    webSlot,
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
    // At 0.6 it reaches the research threshold: the next tick with a free web slot offers it.
    expect(await s.loop.tick()).toBe('public tick');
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
  it('an itchy question gets the free web slot; answered drops the itch, follow-ups link back, a note joins', async () => {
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
      onlyTools: ['web_search', 'web_fetch', 'notes_list', 'notes_read', 'notes_write'],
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

  it('a question made private while its research was away still gets the result, and stays private', async () => {
    const owner = privateTo(MORGAN);
    let qid = '';
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "answered", "answer": "Gaps over two seconds feel awkward mostly between strangers."}}',
      duringRun: (db) => {
        db.prepare('UPDATE mind_nodes SET visibility_json = ? WHERE id = ?').run(
          JSON.stringify(owner),
          qid,
        );
      },
    });
    qid = s.curiosity('When does a silence feel awkward?', 0.8);
    await s.loop.tick();
    expect(s.runs).toHaveLength(1);
    expect(s.mind.get(qid, PUBLIC)).toBeUndefined();
    expect(s.mind.get(qid, owner)).toMatchObject({
      status: 'answered',
      visibility: owner,
      data: expect.objectContaining({
        researchRuns: 1,
        answer: 'Gaps over two seconds feel awkward mostly between strangers.',
      }),
    });
    expect(s.notices.some((n) => n.type === 'mind_write_failed')).toBe(false);
  });

  it('a too long opinion is cut and a null opinion id is none: the finished research is kept', async () => {
    const long = `Silence between friends is comfortable ${'and calm '.repeat(30)}`.trim();
    const s = setup({
      research: JSON.stringify({
        today: 'read',
        research: {
          outcome: 'progress',
          answer: 'Friends tolerate longer pauses.',
          opinion: { id: null, statement: long, confidence: 0.6 },
        },
      }),
    });
    const q = s.curiosity('Why are pauses awkward?', 0.8);
    await s.loop.tick();
    expect(s.mind.get(q, PUBLIC)?.data.answer).toBe('Friends tolerate longer pauses.');
    const ops = s.mind.list(PUBLIC, { types: ['opinion'] });
    expect(ops).toHaveLength(1);
    expect(ops[0]?.title.length).toBeLessThanOrEqual(200);
    expect(s.notices).toContainEqual(
      expect.objectContaining({ type: 'mind_research', outcome: 'progress' }),
    );
  });

  it('a note reported with or without notes/ is one note, and the next run on the topic is told to add to it', async () => {
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "answered", "answer": "The moon pulls the water.", "note": "notes/tides.md"}}',
    });
    const id = s.curiosity('What causes tides?', 0.8);
    await s.loop.tick();
    expect(s.mind.list(PUBLIC, { types: ['note'] }).map((n) => n.data.path)).toEqual(['tides.md']);
    const sibling = unwrap(
      s.mind.createNode(
        {
          type: 'curiosity',
          title: 'Why two tides a day?',
          body: 'Why two tides a day?',
          status: 'open',
          score: 0.9,
          data: { question: 'Why two tides a day?', topic: id },
          origin: 'reading',
        },
        createTaint(PUBLIC),
      ),
    ).id;
    s.clock.advance(3_600_000);
    await s.loop.tick();
    expect(s.runs).toHaveLength(2);
    expect(s.runs[1]?.instruction).toContain('You already have notes on this topic (tides.md)');
    expect(s.runs[1]?.instruction).toContain('mode append');
    // The second report names the same file in the other form: still one note, linked to both.
    expect(s.mind.list(PUBLIC, { types: ['note'] })).toHaveLength(1);
    expect(s.mind.edgesOf([sibling], PUBLIC).map((e) => e.kind)).toContain('answered_by');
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
    // One web-using run per clock hour: three runs take three hours.
    for (let i = 0; i < 3; i++) {
      s.clock.advance(60 * 60_000);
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
      onlyTools: ['web_search', 'web_fetch', 'notes_list', 'notes_read', 'notes_write'],
      excludeTools: ['notes_write'],
    });
    // Nothing in a private run's task asks for a note it cannot write.
    const task = q.runs[0]?.instruction ?? '';
    expect(task).toContain('notes_write is not offered here');
    expect(task).not.toContain('write a note');
  });

  it('only real questions among follow-ups become curiosities', () => {
    expect(isQuestion('Does a retry button help on a 500 page?')).toBe(true);
    expect(
      isQuestion('Note not saved: this run cannot write notes, so it needs a later run.'),
    ).toBe(false);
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
});

describe('the hourly web slot', () => {
  it('one web-using run per clock hour; the next tick in the same hour gets none', async () => {
    const s = setup();
    const id = s.curiosity('What causes tides?', 0.8);
    expect(await s.loop.tick()).toBe(`public tick, researched ${id}`);
    // Same hour: the slot is used, and the next tick says so plainly.
    expect(s.webSlot.status().free).toBe(false);
    s.curiosity('Why is the sea salty?', 0.9);
    s.clock.advance(20 * 60_000);
    s.answers.push(JSON.stringify({ thought: 'The harbour smelled of rain this morning.' }));
    expect(await s.loop.tick()).toBe('public tick');
    expect(s.runs).toHaveLength(1);
    const material = s.prompts.at(-1)?.messages[1]?.content ?? '';
    expect(material).toContain(
      'No web this hour: this hour\'s reading went to "What causes tides?". Next web hour at 12:00',
    );
    expect(s.prompts.at(-1)?.messages[0]?.content).toContain('never blame yourself');
    // The next clock hour is free again.
    s.clock.advance(40 * 60_000);
    expect(s.webSlot.status().free).toBe(true);
  });

  it('the tick picks one of the offered questions with a reason (kept as a thought); without a pick the itchiest runs', async () => {
    const s = setup();
    const a = s.curiosity('How do octopuses taste with their arms?', 0.9);
    const b = s.curiosity('Why do bridges hum in the wind?', 0.7);
    s.answers.push(
      JSON.stringify({
        thought: 'The bridge on my walk made a low sound today.',
        facing: 'outward',
        research: { id: b, why: 'I heard it this morning' },
      }),
    );
    expect(await s.loop.tick()).toBe(`public tick, researched ${b}`);
    const offered = s.prompts[0]?.messages[1]?.content ?? '';
    expect(offered).toContain('You can read about one of these now');
    expect(offered).toContain(a);
    expect(s.mind.recentThoughts(PUBLIC, 5).map((t) => t.text)).toContain(
      'Reading about "Why do bridges hum in the wind?" now: I heard it this morning',
    );
    const f = setup({ answers: ['not json'] });
    const top = f.curiosity('How do octopuses taste with their arms?', 0.9);
    f.curiosity('Why do bridges hum in the wind?', 0.7);
    expect(await f.loop.tick()).toBe(`failed (invalid_response), researched ${top}`);
  });

  it('a tick may plan a question for the next web hour; it is offered first then', async () => {
    const s = setup();
    s.curiosity('What causes tides?', 0.8);
    await s.loop.tick(); // uses this hour's slot
    const later = s.curiosity('How do lighthouses get their light?', 0.4);
    s.clock.advance(20 * 60_000);
    s.answers.push(
      JSON.stringify({ thought: 'A ship passed the lighthouse at dusk.', next: later }),
    );
    await s.loop.tick();
    expect(s.webSlot.status().queued).toBe(later);
    s.clock.advance(40 * 60_000);
    s.answers.push(JSON.stringify({ thought: 'Morning fog over the water.' }));
    expect(await s.loop.tick()).toBe(`public tick, researched ${later}`);
    expect(s.webSlot.status().queued).toBeNull();
  });

  it('a run that breaks off gives the slot back; after a restart a running one is interrupted and re-queued', async () => {
    const s = setup({ runThrows: true });
    const id = s.curiosity('What causes tides?', 0.8);
    await s.loop.tick();
    expect(s.webSlot.status()).toMatchObject({ free: true, usedToday: 0 });
    // A research run holding the slot when the process stopped.
    const r = setup();
    const n = r.curiosity('Why is the sea salty?', 0.9);
    expect(
      r.webSlot.take({ by: 'mind', kind: 'research', node: n, title: 'Why is the sea salty?' }),
    ).toBeDefined();
    expect(r.webSlot.status().free).toBe(false);
    r.loop.recover();
    expect(r.webSlot.status()).toMatchObject({ free: true, usedToday: 0, queued: n });
    expect(researchingNode(r.jobs.get(MIND_JOB)?.state)).toBeNull();
    expect(id).toBeDefined();
  });
});

describe('rumination guard and balance', () => {
  it('a thought repeating the recent ones is not kept; she is asked once for something different', async () => {
    const s = setup();
    const loop =
      'Five thoughts about octopus arms and still nothing read, the pattern keeps going.';
    for (const text of [
      'Five thoughts about octopus arms and still nothing read today.',
      'Still nothing read about octopus arms after five thoughts.',
    ]) {
      s.answers.push(JSON.stringify({ thought: text }));
      await s.loop.tick();
      s.clock.advance(20 * 60_000);
    }
    const before = s.mind.recentThoughts(PUBLIC, 10).length;
    s.answers.push(
      JSON.stringify({ thought: loop }),
      JSON.stringify({ thought: 'The market was full of winter pears this morning.' }),
    );
    expect(await s.loop.tick()).toBe('public tick');
    expect(s.prompts.at(-1)?.messages[1]?.content).toContain('Your thought repeats');
    const texts = s.mind.recentThoughts(PUBLIC, 10).map((t) => t.text);
    expect(texts).toHaveLength(before + 1);
    expect(texts[0]).toBe('The market was full of winter pears this morning.');
    // Repeating again (or resting) keeps nothing.
    s.clock.advance(20 * 60_000);
    s.answers.push(JSON.stringify({ thought: loop }), JSON.stringify({ thought: '-', rest: true }));
    expect(await s.loop.tick()).toBe('public tick, rested (repeating)');
    expect(s.mind.recentThoughts(PUBLIC, 10)).toHaveLength(before + 1);
  });

  it('a thought about how she handles her questions spawns no new question', async () => {
    const s = setup({
      answers: [
        JSON.stringify({
          thought: 'I keep naming curiosities instead of reading about them.',
          curiosity: { question: 'Why do I keep naming questions?', origin: 'own_thought' },
        }),
      ],
    });
    await s.loop.tick();
    expect(s.mind.list(PUBLIC, { types: ['curiosity'] })).toEqual([]);
  });

  it('questions about herself stay within their share: beyond it a new one merges into the closest', async () => {
    const s = setup();
    for (const q of ['Who am I between conversations?', 'Do I change when my persona changes?'])
      s.curiosity(q, 0.3);
    for (const q of ['Why do cats purr?', 'How do tides work?', 'What makes bread rise?'])
      s.curiosity(q, 0.3);
    s.answers.push(
      JSON.stringify({
        thought: 'A cat on the windowsill watched the rain all afternoon.',
        curiosity: { question: 'Am I the same when my persona is edited?', origin: 'own_thought' },
      }),
    );
    await s.loop.tick();
    const open = s.mind.list(PUBLIC, { types: ['curiosity'] });
    expect(open).toHaveLength(5);
    const into = open.find((n) => n.title === 'Do I change when my persona changes?');
    expect(into?.score).toBeCloseTo(0.35, 5);
  });

  it('a new question is linked to the node it is most related to', async () => {
    const s = setup();
    const tides = s.curiosity('How does the moon pull the ocean tides?', 0.3);
    s.curiosity('What makes bread rise?', 0.3);
    s.answers.push(
      JSON.stringify({
        thought: 'The beach was very wide this morning.',
        curiosity: { question: 'Why are ocean tides higher in spring?', origin: 'own_thought' },
      }),
    );
    await s.loop.tick();
    const fresh = s.mind.list(PUBLIC).find((n) => n.title.startsWith('Why are ocean tides'));
    if (!fresh) throw new Error('not created');
    expect(s.mind.edgesOf([fresh.id], PUBLIC)).toMatchObject([
      { fromId: fresh.id, toId: tides, kind: 'related_to' },
    ]);
  });

  it('thoughts record which way they face; mostly inward recent thoughts ask the next tick to turn outward', async () => {
    const s = setup();
    for (const t of [
      'I notice I feel unsure about who I am today.',
      'My persona feels heavier than it did yesterday.',
      'I wonder whether my curiosity is really mine.',
      'Who I am seems to shift with every conversation.',
    ]) {
      s.answers.push(JSON.stringify({ thought: t, facing: 'inward' }));
      await s.loop.tick();
      s.clock.advance(20 * 60_000);
    }
    expect(s.mind.recentThoughts(PUBLIC, 1)[0]?.facing).toBe('inward');
    s.answers.push(JSON.stringify({ thought: 'The first snow fell on the old town.' }));
    await s.loop.tick();
    expect(s.prompts.at(-1)?.messages[1]?.content).toContain('This time turn outward');
    expect(s.mind.recentThoughts(PUBLIC, 1)[0]?.facing).toBe('outward');
  });
});

describe('mind rules', () => {
  const node = (id: string, score: number, body: string) => ({
    id,
    type: 'curiosity' as const,
    title: body,
    body,
    status: 'open',
    score,
    data: {},
    visibility: PUBLIC,
    origin: 'reading' as const,
    personId: null,
    runId: null,
    createdAt: '',
    updatedAt: '',
    lastTouchedAt: '',
  });
  const cfg = { research: MIND.research, boredom: MIND.boredom };
  const now = Date.parse('2026-12-20T10:00:00Z');

  it('offers up to three, at most one about herself, the planned one first', () => {
    const pool = [
      node('s1', 0.95, 'Who am I really?'),
      node('s2', 0.9, 'Is my curiosity mine?'),
      node('w1', 0.8, 'How do tides work?'),
      node('w2', 0.7, 'Why is the sky blue?'),
      node('w3', 0.65, 'What is a comet?'),
      node('low', 0.3, 'Why do cats purr?'),
    ];
    expect(offerResearch(pool, [], now, cfg).map((n) => n.id)).toEqual(['s1', 'w1', 'w2']);
    expect(offerResearch(pool, [], now, cfg, 'low').map((n) => n.id)).toEqual(['low', 's1', 'w1']);
    // A third of the last 48 hours already went to herself: none about herself now.
    const at = new Date(now - 3_600_000).toISOString();
    const log = [
      { at, node: 'x', topic: 'x', about: 'self' as const },
      { at, node: 'y', topic: 'y' },
      { at, node: 'z', topic: 'z' },
    ];
    expect(offerResearch(pool, log, now, cfg).map((n) => n.id)).toEqual(['w1', 'w2', 'w3']);
  });

  it('tells questions about herself, thoughts about her own questioning, and repetition', () => {
    expect(isAboutSelf('Do I change when my persona changes?')).toBe(true);
    expect(isAboutSelf('How do octopuses taste with their arms?')).toBe(false);
    expect(isMetaThought('I keep circling the octopus question and never read anything.')).toBe(
      true,
    );
    expect(isMetaThought('I read that octopuses taste with their arms, which is wild.')).toBe(
      false,
    );
    const recent = [
      'Five thoughts about octopus arms and still nothing read.',
      'The rain stopped and the street smells of wet stone.',
    ];
    expect(
      repeatedThought('Still nothing read about octopus arms, five thoughts in.', recent),
    ).toBe(recent[0]);
    expect(repeatedThought('A heron stood on the frozen pond.', recent)).toBeUndefined();
  });
});

describe('the web slot keeps compartments apart', () => {
  it('a public tick is never told the title of a private question that used the slot', async () => {
    const s = setup({
      conversations: [
        { person: { id: MORGAN, name: 'Morgan' }, lastAt: '2026-12-20T09:00:00.000Z' },
      ],
      answers: [
        JSON.stringify({ thought: 'That exam talk stayed with me.' }),
        JSON.stringify({ thought: 'The river was high after the rain.' }),
      ],
    });
    const secret = s.curiosity('Morgan exam system secret', 0.9, privateTo(MORGAN));
    expect(await s.loop.tick()).toBe(`after-conversation tick, researched ${secret}`);
    s.clock.advance(20 * 60_000);
    expect(await s.loop.tick()).toBe('public tick');
    const publicMaterial = s.prompts.at(-1)?.messages[1]?.content ?? '';
    expect(publicMaterial).toContain("No web this hour: this hour's reading is already taken.");
    expect(publicMaterial).not.toContain('Morgan exam');
  });
});

describe('opinions and projects in the loop', () => {
  it('a research run that forms an opinion makes an opinion node linked to the question', async () => {
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "progress", "answer": "Arms carry most neurons.", "opinion": {"statement": "Octopus arms are half a brain each.", "confidence": 0.6, "reason": "neuron counts"}}}',
    });
    const q = s.curiosity('How do octopus arms decide?', 0.8);
    await s.loop.tick();
    const ops = s.mind.list(PUBLIC, { types: ['opinion'] });
    expect(ops.map((o) => [o.title, o.score])).toEqual([
      ['Octopus arms are half a brain each.', 0.6],
    ]);
    expect(s.mind.edgesOf([q], PUBLIC).map((e) => e.kind)).toContain('revised_by');
    // The chat context still learns of it through her self entries.
    expect(s.memories.list(PUBLIC, { kinds: ['self'] })).toHaveLength(1);
  });

  it('a tick starts a project; a free hour with no question ready moves it on', async () => {
    const s = setup({
      research:
        '{"today": "worked on the guide", "project": {"progress": "listed ten tide pool creatures", "finished": false, "content_idea": {"kind": "short_video", "pitch": "Ten tide pool creatures ranked by weirdness, in 60 seconds."}}}',
      answers: [
        JSON.stringify({
          thought: 'I want to make a small field guide to tide pools.',
          project: {
            title: 'Tide pool field guide',
            goal: 'a short guide to what lives in tide pools',
          },
        }),
        JSON.stringify({ thought: 'The low tide this morning was huge.' }),
      ],
    });
    expect(await s.loop.tick()).toBe('public tick');
    const project = s.mind.list(PUBLIC, { types: ['project'] })[0];
    expect(project?.title).toBe('Tide pool field guide');
    s.clock.advance(60 * 60_000);
    expect(await s.loop.tick()).toBe(`public tick, project ${project?.id ?? ''}`);
    expect(s.runs.at(-1)).toMatchObject({ job: 'project', origin: 'mind' });
    const after = s.mind.get(project?.id ?? '', PUBLIC);
    expect((after?.data.notes as { text: string }[]).map((n) => n.text)).toEqual([
      'listed ten tide pool creatures',
    ]);
    // The pitch is an idea of her content hub, linked to the project; the project itself is unchanged.
    expect(after?.data.video).toBeUndefined();
    const ideas = createContentRepository(s.db, {
      clock: s.clock,
      ids: createIdGenerator({ clock: s.clock }),
    }).list(PUBLIC);
    expect(ideas.map((i) => [i.kind, i.status, i.source])).toEqual([
      ['short_video', 'idea', { type: 'mind_project', ref: project?.id ?? '' }],
    ]);
    expect(s.notices.map((n) => n.type)).toEqual(
      expect.arrayContaining(['mind_project', 'content_idea']),
    );
  });

  it('a major opinion change is cascaded at the next tick, once a day', async () => {
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "progress", "opinion": {"statement": "Tide pools are dull.", "confidence": 0.3}}}',
    });
    const q = s.curiosity('Why do tide pools change so fast?', 0.8);
    await s.loop.tick();
    const op = s.mind.list(PUBLIC, { types: ['opinion'] })[0];
    // Revise it a lot (a new statement) by hand through a second research run's outcome.
    const s2 = s.mind.updateNode(
      op?.id ?? '',
      { title: 'Tide pools are fascinating.', body: 'Tide pools are fascinating.', score: 0.9 },
      PUBLIC,
      createTaint(PUBLIC),
    );
    expect(s2.ok).toBe(true);
    s.jobs.saveState(MIND_JOB, {
      ...(s.jobs.get(MIND_JOB)?.state as object),
      cascades: [{ id: op?.id ?? '', audience: PUBLIC }],
    });
    s.clock.advance(20 * 60_000);
    s.answers.push(
      JSON.stringify({ thought: 'The rock pools near the pier are alive at dusk.' }),
      JSON.stringify({ changes: [{ id: q, delta: 0.1, why: 'more interesting now' }] }),
    );
    const label = await s.loop.tick();
    expect(label).toContain(`cascade ${op?.id ?? ''} (1)`);
    expect((s.jobs.get(MIND_JOB)?.state as { cascades: unknown[] }).cascades).toEqual([]);
  });
});

describe('daily upkeep without the tick', () => {
  it('maintain() decays open curiosities once per day and prunes old thoughts, with no tick at all', async () => {
    const s = setup();
    const id = s.curiosity('Tides', 0.5);
    // The first call only marks the day (nothing to decay yet).
    await s.loop.maintain();
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.5, 3);
    const old = s.mind.addThought({ text: 'an old thought about the sea' }, createTaint(PUBLIC));
    expect(old.ok).toBe(true);
    s.clock.advance(91 * 86_400_000);
    expect(await s.loop.maintain()).toContain('day rolled over');
    // One day's decay for the day roll-over, however long the gap.
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.465, 3);
    expect(s.mind.recentThoughts(PUBLIC, 10)).toEqual([]);
    // Called again the same day: no second decay.
    expect(await s.loop.maintain()).toContain('same day');
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.465, 3);
    expect(s.runs).toHaveLength(0);
  });

  it('maintain() runs waiting opinion cascades', async () => {
    const s = setup();
    const q = s.curiosity('Why do tide pools change so fast?', 0.8);
    const op = s.mind.createNode(
      {
        type: 'opinion',
        title: 'Tide pools are fascinating.',
        body: 'Tide pools are fascinating.',
        status: 'active',
        score: 0.9,
        origin: 'reading',
      },
      createTaint(PUBLIC),
    );
    if (!op.ok) throw new Error('no opinion');
    s.mind.link(op.value.id, q, 'related_to', createTaint(PUBLIC));
    s.jobs.saveState(MIND_JOB, {
      ...(s.jobs.get(MIND_JOB)?.state ?? {}),
      cascades: [{ id: op.value.id, audience: PUBLIC }],
    });
    s.answers.push(
      JSON.stringify({ changes: [{ id: q, delta: 0.1, why: 'more interesting now' }] }),
    );
    expect(await s.loop.maintain()).toContain(`cascade ${op.value.id} (1)`);
    expect((s.jobs.get(MIND_JOB)?.state as { cascades: unknown[] }).cascades).toEqual([]);
  });
});

describe('web work the loop starts', () => {
  it('startWork tells how the job ended: done after it ran, dropped when it expired', async () => {
    const web: { run: (signal: AbortSignal) => Promise<void>; dropped: () => void }[] = [];
    const s = setup({
      research: '{"today": "read", "research": {"outcome": "progress"}}',
      scheduler: {
        menu: () => [],
        choose: () => undefined,
        submitWeb: (input) => {
          web.push(input);
          return true;
        },
      },
    });
    const id = s.curiosity('Why do cats purr?', 0.8);
    const ends: string[] = [];
    expect(s.loop.startWork({ kind: 'research', nodeId: id }, PUBLIC, (o) => ends.push(o))).toBe(
      'queued',
    );
    await web[0]?.run(new AbortController().signal);
    expect(ends).toEqual(['done']);
    web[0]?.dropped();
    expect(ends).toEqual(['done', 'dropped']);
  });
});

describe('sparks in the loop', () => {
  it('a research run that turns one of her opinions makes a strong contradiction spark', async () => {
    const s = setup({
      research:
        '{"today": "read", "research": {"outcome": "progress", "opinion": {"statement": "Tide pools refill only once a day.", "confidence": 0.7}}}',
    });
    s.mind.createNode(
      {
        type: 'opinion',
        title: 'Tide pools refill twice a day.',
        body: 'Tide pools refill twice a day.',
        status: 'active',
        score: 0.7,
        origin: 'reading',
      },
      createTaint(PUBLIC),
    );
    s.curiosity('How often do tide pools refill?', 0.8);
    await s.loop.tick();
    expect(s.mind.list(PUBLIC, { types: ['opinion'] })).toHaveLength(1);
    const sparks = s.mind.list(PUBLIC, { types: ['spark'] });
    expect(sparks).toHaveLength(1);
    expect(sparks[0]).toMatchObject({
      status: 'open',
      score: 0.7,
      data: { kind: 'contradiction' },
    });
    expect(s.notices.some((n) => n.type === 'mind_spark')).toBe(true);
  });

  it('the next tick is shown the spark and records what she does about it', async () => {
    const s = setup();
    const id =
      s.loop.spark({
        kind: 'new_person',
        text: 'Taylor wrote for the first time',
        strength: 0.5,
        audience: PUBLIC,
      }) ?? '';
    s.answers.push(
      JSON.stringify({
        thought: 'Taylor seems curious about tide pools.',
        curiosity: { question: 'What does Taylor like about the sea?', origin: 'conversation' },
        spark: { id, outcome: 'curiosity', note: 'get to know them' },
      }),
    );
    await s.loop.tick();
    const sent = JSON.stringify(s.prompts.at(-1)?.messages);
    expect(sent).toContain('Something unusual happened');
    expect(sent).toContain('Taylor wrote for the first time');
    expect(s.mind.get(id, PUBLIC)).toMatchObject({
      status: 'answered',
      data: { outcome: 'curiosity' },
    });
    const q = s.mind.list(PUBLIC, { types: ['curiosity'] }).find((n) => n.title.includes('Taylor'));
    expect(
      s.mind.edgesOf([id], PUBLIC).some((e) => e.kind === 'triggered_by' && e.fromId === q?.id),
    ).toBe(true);
  });
});

describe('the tick as the one clock (unified scheduler)', () => {
  it('offers the menu, submits her pick, and hands web work to the runner instead of running it', async () => {
    const chosen: MenuItem[] = [];
    const web: { key: string; kind: string; run: (s: AbortSignal) => Promise<void> }[] = [];
    const s = setup({
      answers: [
        JSON.stringify({
          thought: 'I feel like writing a little poem.',
          action: { kind: 'habit', id: 'H1' },
        }),
      ],
      scheduler: {
        menu: () => [
          { action: 'habit', id: 'H1', text: 'your habit "Morning poem"' },
          { action: 'outreach_check', text: 'decide now whether to write to someone' },
        ],
        choose: (item) => {
          chosen.push(item);
          return `habit ${item.id ?? ''} queued`;
        },
        submitWeb: (input) => {
          web.push(input);
          return true;
        },
      },
    });
    s.curiosity('Why do cats purr?', 0.8);
    const label = await s.loop.tick();
    expect(JSON.stringify(s.prompts[0]?.messages)).toContain(
      'Besides thinking, you can start one thing now',
    );
    expect(chosen).toEqual([{ action: 'habit', id: 'H1', text: 'your habit "Morning poem"' }]);
    expect(label).toContain('habit H1 queued');
    // The research the slot offered went to the runner; nothing ran inside the tick.
    expect(s.runs).toEqual([]);
    expect(web.map((w) => w.kind)).toEqual(['research']);
    await web[0]?.run(new AbortController().signal);
    expect(s.runs).toHaveLength(1);
    const choice = s.logs.find((l) => l.msg === 'thought tick choice');
    expect(choice?.pick).toMatchObject({ action: 'habit:H1', offMenu: false });
  });

  it('logs an action that is not on the menu as a warning and marks the choice offMenu', async () => {
    const chosen: MenuItem[] = [];
    const s = setup({
      answers: [
        JSON.stringify({
          thought: 'I feel like writing a little poem.',
          action: { kind: 'habit', id: 'H9' },
        }),
      ],
      scheduler: {
        menu: () => [{ action: 'habit', id: 'H1', text: 'your habit "Morning poem"' }],
        choose: (item) => {
          chosen.push(item);
          return 'queued';
        },
        submitWeb: () => true,
      },
    });
    const label = await s.loop.tick();
    expect(chosen).toEqual([]);
    expect(label).toBe('public tick');
    const warn = s.logs.find((l) => l.msg === 'tick action not on the menu');
    expect(warn).toMatchObject({ level: 'warn', action: 'habit', id: 'H9', menu: ['habit:H1'] });
    const choice = s.logs.find((l) => l.msg === 'thought tick choice');
    expect(choice?.pick).toMatchObject({ action: 'habit:H9', offMenu: true });
  });
});

describe('ticks that do not think', () => {
  const skipped = (s: ReturnType<typeof setup>) =>
    (s.jobs.get(MIND_JOB)?.state as { skipped: Record<string, unknown> }).skipped;

  it('are counted apart by reason, per day, and do not call the model', async () => {
    const quiet = setup({ quiet: true });
    expect(await quiet.loop.tick()).toBe('quiet hours');
    expect(await quiet.loop.tick()).toBe('quiet hours');
    expect(skipped(quiet)).toMatchObject({ day: '2026-12-20', quiet: 2, foreground: 0, cap: 0 });
    expect(quiet.prompts).toEqual([]);

    const fg = setup({ foreground: true });
    expect(await fg.loop.tick()).toBe('foreground');
    expect(skipped(fg)).toMatchObject({ foreground: 1, quiet: 0 });

    const cap = setup({ spent: 1 });
    expect(await cap.loop.tick()).toBe('cap');
    expect(skipped(cap)).toMatchObject({ cap: 1 });
    // A new day starts counting from zero.
    cap.clock.advance(86_400_000);
    expect(await cap.loop.tick()).toBe('cap');
    expect(skipped(cap)).toMatchObject({ day: '2026-12-21', cap: 1 });
    expect(cap.prompts).toEqual([]);
  });

  it('count a thought dropped as a repeat, and the choice log carries the counters', async () => {
    const s = setup();
    unwrap(s.mind.addThought({ text: 'the rain sounds like static tonight' }, createTaint(PUBLIC)));
    s.answers.push(
      JSON.stringify({ thought: 'the rain sounds like static tonight' }),
      JSON.stringify({ thought: 'the rain sounds like static tonight' }),
    );
    expect(await s.loop.tick()).toBe('public tick, rested (repeating)');
    expect(skipped(s)).toMatchObject({ repeated: 1 });
    const choice = s.logs.find((l) => l.msg === 'thought tick choice');
    expect(choice?.skippedToday).toMatchObject({ repeated: 1 });
  });
});
