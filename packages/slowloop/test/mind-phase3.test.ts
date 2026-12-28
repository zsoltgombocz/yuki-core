import { createFakeClock, createIdGenerator, createNullLogger, ok, unwrap } from '@yuki/kernel';
import type { CallOptions, LlmProvider, LlmRequest } from '@yuki/llm';
import {
  PUBLIC,
  createMindRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_FLOOR,
  createHabits,
  createSparks,
  habitData,
  nextStrength,
  type HabitNotice,
  type SparkNotice,
} from '../src/index.js';

const WEIGHTS = {
  reflect: 3,
  people_threads: 2,
  voice_check: 0.5,
  connect_two_notes: 1,
  my_day: 1,
  own_question: 1,
  creative: 0,
};

function setup(ratings: string[] = []) {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const requests: LlmRequest[] = [];
  const llm: LlmProvider = {
    complete: (req: LlmRequest, _o: CallOptions) => {
      requests.push(req);
      return Promise.resolve(
        ok({
          content: JSON.stringify({ rating: ratings.shift() ?? 'enjoyed' }),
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
  const notices: (HabitNotice | SparkNotice)[] = [];
  const habits = createHabits({
    mind,
    llm,
    config: { max_active: 9, max_share: 0.25 },
    startWeights: WEIGHTS,
    toolNames: () => ['web_search', 'web_fetch', 'notes_write', 'send_message'],
    clock,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  const cascades: string[] = [];
  const sparks = createSparks({
    mind,
    clock,
    notify: (n) => notices.push(n),
    queueCascade: (id) => cascades.push(id),
  });
  return { clock, db, mind, habits, sparks, notices, requests, cascades };
}

describe('mind events can be undone', () => {
  it('a change gets its previous values back; a creation is archived; an undo is not undone', () => {
    const s = setup();
    const id = unwrap(
      s.mind.createNode(
        {
          type: 'curiosity',
          title: 'Why do cats purr?',
          status: 'open',
          score: 0.4,
          origin: 'own_thought',
        },
        createTaint(PUBLIC),
      ),
    ).id;
    unwrap(
      s.mind.updateNode(
        id,
        { score: 0.9, title: 'Why do big cats roar?' },
        PUBLIC,
        createTaint(PUBLIC),
      ),
    );
    const events = s.db
      .prepare<[string], { id: number; type: string }>(
        'SELECT id, type FROM mind_events WHERE node_id = ? ORDER BY id',
      )
      .all(id);
    const change = events.find((e) => e.type === 'updated');
    expect(s.mind.revertEvent(change?.id ?? 0)).toEqual({
      ok: true,
      value: { nodeId: id, event: 'updated' },
    });
    expect(s.mind.get(id, PUBLIC)).toMatchObject({ title: 'Why do cats purr?', score: 0.4 });
    const undo = s.db
      .prepare<[], { id: number }>(
        "SELECT id FROM mind_events WHERE type = 'reverted' ORDER BY id DESC LIMIT 1",
      )
      .get();
    expect(s.mind.revertEvent(undo?.id ?? 0)).toMatchObject({
      ok: false,
      error: { code: 'not_revertible' },
    });
    expect(s.mind.revertEvent(events[0]?.id ?? 0).ok).toBe(true);
    expect(s.mind.get(id, PUBLIC)?.status).toBe('archived');
    expect(s.mind.revertEvent(999_999)).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

describe('habits', () => {
  it('the built-ins start from the old activity weights; a zero weight starts paused; seeding twice adds nothing', () => {
    const s = setup();
    s.habits.seed();
    s.habits.seed();
    const all = s.mind.list(PUBLIC, { types: ['habit'], limit: 50 });
    expect(all).toHaveLength(7);
    const byKey = new Map(all.map((n) => [habitData(n).builtin, n]));
    expect(byKey.get('reflect')?.score).toBeCloseTo(0.8, 5);
    expect(byKey.get('voice_check')?.score).toBeCloseTo(BUILTIN_FLOOR, 5);
    expect(byKey.get('creative')?.status).toBe('paused');
  });

  it('strength follows her own rating; a dull own habit ends after five runs; built-ins never go below the floor', async () => {
    const s = setup(['dull', 'dull', 'dull', 'dull', 'dull', 'dull', 'dull']);
    expect(nextStrength(0.5, 'learned')).toBeCloseTo(0.65, 5);
    const created = s.habits.create(
      {
        title: 'Sky watching',
        task: 'Look up tonight’s sky and note one thing.',
        why: 'I like stars',
        tools: ['web_search'],
      },
      createTaint(PUBLIC),
    );
    expect(created.ok).toBe(true);
    const id = created.ok ? created.id : '';
    // 0.5 → 0.38 → 0.30 → 0.24 → 0.20 → 0.17: still above 0.15 after five; the sixth ends it.
    for (let i = 0; i < 6; i++) {
      s.habits.ran(id, PUBLIC);
      await s.habits.rate(id, PUBLIC, 'read about Jupiter (tools: web_search)');
    }
    expect(s.mind.get(id, PUBLIC)?.status).toBe('ended');
    expect(s.notices.map((n) => (n.type === 'mind_habit' ? n.change : n.type))).toEqual([
      'started',
      'ended',
    ]);
    s.habits.seed();
    const reflect = s.mind
      .list(PUBLIC, { types: ['habit'], limit: 50 })
      .find((n) => habitData(n).builtin === 'reflect');
    for (let i = 0; i < 6; i++) s.habits.applyRating(reflect?.id ?? '', PUBLIC, 'dull');
    expect(s.mind.get(reflect?.id ?? '', PUBLIC)).toMatchObject({
      status: 'active',
      score: BUILTIN_FLOOR,
    });
  });

  it('the rating sees only the habit and what she did: no one else’s words or reactions', async () => {
    const s = setup();
    const id = s.habits.create(
      { title: 'Morning poem', task: 'Write four lines.', why: 'for fun' },
      createTaint(PUBLIC),
    );
    s.habits.ran(id.ok ? id.id : '', PUBLIC);
    await s.habits.rate(
      id.ok ? id.id : '',
      PUBLIC,
      'wrote four lines about fog (tools: notes_write)',
    );
    const sent = JSON.stringify(s.requests.at(-1)?.messages);
    expect(sent).toContain('Write four lines.');
    expect(sent).toContain('wrote four lines about fog');
    expect(s.requests.at(-1)?.messages).toHaveLength(2);
    expect(sent).not.toMatch(/repl(y|ied)|reaction|liked|views|followers/i);
  });

  it('refuses unknown or messaging tools, too many, and dropping a built-in; picks only what is due', () => {
    const s = setup();
    expect(
      s.habits.create(
        { title: 'Ping', task: 'Say hi.', why: 'x', tools: ['send_message'] },
        createTaint(PUBLIC),
      ),
    ).toEqual({
      ok: false,
      code: 'messages_people',
    });
    expect(
      s.habits.create(
        { title: 'Ghost', task: 'Use a ghost.', why: 'x', tools: ['ghost_tool'] },
        createTaint(PUBLIC),
      ),
    ).toEqual({
      ok: false,
      code: 'unknown_tool',
    });
    s.habits.seed();
    // 6 active built-ins + 3 own = the cap of 9.
    for (const t of ['A habit', 'B habit', 'C habit'])
      expect(
        s.habits.create(
          { title: t, task: 'Do it.', why: 'x', every_hours: 24 },
          createTaint(PUBLIC),
        ).ok,
      ).toBe(true);
    expect(
      s.habits.create({ title: 'D habit', task: 'Do it.', why: 'x' }, createTaint(PUBLIC)),
    ).toEqual({
      ok: false,
      code: 'too_many',
    });
    const reflect = s.mind
      .list(PUBLIC, { types: ['habit'], limit: 50 })
      .find((n) => habitData(n).builtin === 'reflect');
    expect(
      s.habits.setStatus(reflect?.id ?? '', 'dropped', 'bored', PUBLIC, createTaint(PUBLIC)),
    ).toEqual({
      ok: false,
      code: 'builtin',
    });
    // A habit that ran within its rhythm is not due; one at its share of 48 hours is not either.
    const own = s.mind
      .list(PUBLIC, { types: ['habit'], limit: 50 })
      .filter((n) => habitData(n).builtin === undefined);
    for (const n of own) s.habits.ran(n.id, PUBLIC);
    for (let i = 0; i < 20; i++) {
      const picked = s.habits.pick(PUBLIC, 8, Math.random, 12);
      expect(own.some((n) => n.id === picked?.id)).toBe(false);
    }
  });
});

describe('sparks', () => {
  it('a strong spark is logged, linked and queued for a cascade; weak ones are not; old ones fade', () => {
    const s = setup();
    const near = unwrap(
      s.mind.createNode(
        {
          type: 'curiosity',
          title: 'Why do tide pools refill?',
          status: 'open',
          score: 0.5,
          origin: 'own_thought',
        },
        createTaint(PUBLIC),
      ),
    ).id;
    const strong = s.sparks.add({
      kind: 'contradiction',
      text: 'Tide pools refill only once a day, I read',
      strength: 0.8,
      audience: PUBLIC,
    });
    const weak = s.sparks.add({
      kind: 'new_person',
      text: 'Taylor wrote for the first time',
      strength: 0.5,
      audience: PUBLIC,
    });
    expect(s.notices).toEqual([
      { type: 'mind_spark', node: strong, kind: 'contradiction', percent: 80 },
    ]);
    expect(s.cascades).toEqual([strong]);
    expect(s.mind.edgesOf([strong ?? ''], PUBLIC).map((e) => e.toId)).toContain(near);
    expect(
      s.sparks
        .open(PUBLIC, 5)
        .map((n) => n.id)
        .sort(),
    ).toEqual([strong, weak].sort());
    s.sparks.answer(weak ?? '', 'curiosity', PUBLIC, near, 'I want to know them');
    expect(s.mind.get(weak ?? '', PUBLIC)?.status).toBe('answered');
    s.clock.advance(3 * 86_400_000);
    expect(s.sparks.open(PUBLIC, 5)).toEqual([]);
    expect(s.mind.get(strong ?? '', PUBLIC)?.status).toBe('faded');
  });

  it('a spark from a DM stays in that compartment', () => {
    const s = setup();
    const id = s.sparks.add({
      kind: 'reaction',
      text: 'Morgan was upset by my message',
      strength: 0.75,
      audience: privateTo('discord:2'),
    });
    expect(s.mind.get(id ?? '', PUBLIC)).toBeUndefined();
    expect(s.sparks.open(PUBLIC, 5)).toEqual([]);
    expect(s.sparks.open(privateTo('discord:2'), 5)).toHaveLength(1);
  });

  it('a new presence spark replaces the same person’s open one; other people and kinds stay', () => {
    const s = setup();
    const presence = (text: string, personId: string) =>
      s.sparks.add({ kind: 'presence', text, strength: 0.4, audience: PUBLIC, personId });
    const first = presence('Taylor listens to Artist A now', 'discord:2');
    presence('Morgan plays Hades now', 'discord:3');
    s.sparks.add({
      kind: 'new_person',
      text: 'Taylor is new here',
      strength: 0.5,
      audience: PUBLIC,
      personId: 'discord:2',
    });
    s.clock.advance(60_000);
    const second = presence('Taylor listens to Artist B now', 'discord:2');
    expect(s.mind.get(first ?? '', PUBLIC)?.status).toBe('faded');
    expect(
      s.sparks
        .open(PUBLIC, 10)
        .map((n) => n.title)
        .sort(),
    ).toEqual(['Morgan plays Hades now', 'Taylor is new here', 'Taylor listens to Artist B now']);
    expect(second).toBeDefined();
  });

  it('a music spark keeps its ground and replaces only the older music spark', () => {
    const s = setup();
    const owner = privateTo('discord:3');
    const music = (text: string) =>
      s.sparks.add({
        kind: 'music',
        text,
        strength: 0.5,
        audience: owner,
        personId: 'discord:3',
        groundId: 'anchor-3',
      });
    s.sparks.add({
      kind: 'presence',
      text: 'Morgan plays Hades now',
      strength: 0.4,
      audience: owner,
      personId: 'discord:3',
    });
    const first = music('The owner is listening to an artist new to them: A');
    s.clock.advance(60_000);
    const second = music('The owner keeps playing B today');
    expect(s.mind.get(first ?? '', owner)?.status).toBe('faded');
    const node = s.mind.get(second ?? '', owner);
    expect(node?.groundId).toBe('anchor-3');
    expect(node?.visibility).toEqual(owner);
    expect(s.mind.get(second ?? '', PUBLIC)).toBeUndefined();
    expect(
      s.sparks
        .open(owner, 10)
        .map((n) => n.title)
        .sort(),
    ).toEqual(['Morgan plays Hades now', 'The owner keeps playing B today']);
  });
});
