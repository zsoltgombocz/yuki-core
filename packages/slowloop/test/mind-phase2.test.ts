import { createFakeClock, createIdGenerator, createNullLogger, ok, unwrap } from '@yuki/kernel';
import type { LlmProvider } from '@yuki/llm';
import { PUBLIC, createMindRepository, createTaint, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createOpinions,
  createProjects,
  isMajorChange,
  opinionHistory,
  projectNotes,
  videoIdeaOf,
  type OpinionNotice,
  type ProjectNotice,
} from '../src/index.js';

function llmAnswering(answers: string[]): LlmProvider {
  return {
    complete: () =>
      Promise.resolve(
        ok({
          content: answers.shift() ?? '{"changes": []}',
          toolCalls: [],
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          costUsd: 0,
          model: 'fake',
          latencyMs: 0,
          finishReason: 'stop' as const,
        }),
      ),
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    }),
  };
}

function setup(answers: string[] = []) {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const notices: (OpinionNotice | ProjectNotice)[] = [];
  const opinions = createOpinions({
    mind,
    llm: llmAnswering(answers),
    config: { major_delta: 0.3, max_fanout: 5 },
    clock,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  const projects = createProjects({
    mind,
    config: { max_active: 2 },
    clock,
    notify: (n) => notices.push(n),
  });
  const ctx = { audience: PUBLIC, taint: createTaint(PUBLIC) };
  return { clock, mind, opinions, projects, notices, ctx };
}

describe('opinions', () => {
  it('a new statement starts an opinion; revisions keep every earlier statement with its reason', () => {
    const s = setup();
    const a = s.opinions.apply(
      { statement: 'Tide pools are the best classrooms.', confidence: 0.5, reason: 'read a guide' },
      { ...s.ctx, runId: 'R1' },
    );
    expect(a?.change).toBe('new');
    const id = a?.id ?? '';
    // A small change of confidence is minor; a big one or a new statement is major.
    expect(
      s.opinions.apply(
        { id, statement: 'Tide pools are the best classrooms.', confidence: 0.6 },
        s.ctx,
      )?.change,
    ).toBe('minor');
    expect(
      s.opinions.apply(
        {
          id,
          statement: 'Tide pools are good classrooms, aquariums are better.',
          confidence: 0.6,
          reason: 'a study',
        },
        { ...s.ctx, runId: 'R2' },
      )?.change,
    ).toBe('major');
    const node = s.mind.get(id, PUBLIC);
    expect(opinionHistory(node ?? { data: {} }).map((h) => h.statement)).toEqual([
      'Tide pools are the best classrooms.',
      'Tide pools are the best classrooms.',
      'Tide pools are good classrooms, aquariums are better.',
    ]);
    expect(s.notices.map((n) => (n.type === 'mind_opinion' ? n.change : n.type))).toEqual([
      'new',
      'major',
    ]);
    expect(
      isMajorChange({ statement: 'a', confidence: 0.2 }, { statement: 'a', confidence: 0.5 }, 0.3),
    ).toBe(true);
  });

  it('a tick only nudges confidence by at most 0.1', () => {
    const s = setup();
    const id =
      s.opinions.apply({ statement: 'Night trains beat flights.', confidence: 0.5 }, s.ctx)?.id ??
      '';
    s.opinions.nudge(id, 0.4, 'a nice trip', PUBLIC, s.ctx.taint);
    expect(s.mind.get(id, PUBLIC)?.score).toBeCloseTo(0.6, 5);
  });

  it('a cascade looks again at linked nodes and applies bounded changes', async () => {
    const s = setup();
    const op =
      s.opinions.apply({ statement: 'Octopuses think with their arms.', confidence: 0.7 }, s.ctx)
        ?.id ?? '';
    const q = unwrap(
      s.mind.createNode(
        {
          type: 'curiosity',
          title: 'How do octopus arms decide?',
          status: 'open',
          score: 0.4,
          origin: 'reading',
        },
        s.ctx.taint,
      ),
    ).id;
    s.mind.link(op, q, 'revised_by', s.ctx.taint);
    // The cascade's own model answer asks for more than the bound.
    const opinions = createOpinions({
      mind: s.mind,
      llm: llmAnswering([
        JSON.stringify({ changes: [{ id: q, delta: 0.9, why: 'more urgent now' }] }),
      ]),
      config: { major_delta: 0.3, max_fanout: 5 },
      clock: s.clock,
      logger: createNullLogger(),
      notify: () => undefined,
    });
    expect(await opinions.cascade(op, PUBLIC, s.ctx.taint)).toBe(1);
    expect(s.mind.get(q, PUBLIC)?.score).toBeCloseTo(0.6, 5); // +0.2 at most
  });
});

describe('projects', () => {
  it('at most max_active run at once; notes, finishing and one open video idea at a time', () => {
    const s = setup();
    const a = s.projects.start(
      { title: 'Tide pool field guide', goal: 'a small guide to what lives in tide pools' },
      s.ctx,
    );
    const b = s.projects.start(
      { title: 'Night train map', goal: 'the best night trains of Europe' },
      s.ctx,
    );
    expect(s.projects.start({ title: 'Third', goal: 'too many' }, s.ctx)).toBeUndefined();
    s.projects.note(a ?? '', 'listed ten creatures', s.ctx);
    expect(projectNotes(s.mind.get(a ?? '', PUBLIC) ?? { data: {} }).map((n) => n.text)).toEqual([
      'listed ten creatures',
    ]);
    expect(
      s.projects.proposeVideo(
        a ?? '',
        'Ten creatures hiding in a tide pool, ranked by weirdness.',
        s.ctx,
      ),
    ).toBe(true);
    expect(s.projects.proposeVideo(a ?? '', 'Again', s.ctx)).toBe(false);
    expect(videoIdeaOf(s.mind.get(a ?? '', PUBLIC) ?? { data: {} })?.status).toBe('proposed');
    s.projects.close(b ?? '', 'finished', 'map done', s.ctx);
    expect(s.mind.get(b ?? '', PUBLIC)?.status).toBe('finished');
    expect(s.notices.map((n) => (n.type === 'mind_project' ? n.change : n.type))).toEqual([
      'started',
      'started',
      'mind_video_idea',
      'finished',
    ]);
  });
});
