import { PUBLIC, privateTo } from '@yuki/memory';
import { afterEach, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  attentionSchema,
  mindGraphSchema,
  mindNodeDetailSchema,
  type ObservabilityApiDeps,
} from '../src/index.js';
import { OWNER, startApi } from './helpers.js';

type Api = Awaited<ReturnType<typeof startApi>>;
let running: Api[] = [];
const start = async (extra: Partial<ObservabilityApiDeps> = {}): Promise<Api> => {
  const s = await startApi({ rate_limit_per_minute: 10_000 }, extra);
  running.push(s);
  return s;
};
afterEach(async () => {
  for (const s of running) await s.api.stop();
  running = [];
});

const priv = JSON.stringify(privateTo(OWNER));
const pub = JSON.stringify(PUBLIC);

function curiosity(
  db: Api['db'],
  id: string,
  question: string,
  created: string,
  o: { status?: string; vis?: string; topic?: string; answer?: string } = {},
): void {
  db.prepare(
    `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id,
       created_at, updated_at, last_touched_at, phase)
     VALUES (?, 'curiosity', ?, '', ?, NULL, ?, ?, 'reading', NULL, NULL, ?, ?, ?, 'active')`,
  ).run(
    id,
    question,
    o.status ?? 'dropped',
    JSON.stringify({
      question,
      ...(o.topic !== undefined ? { topic: o.topic } : {}),
      ...(o.answer !== undefined ? { answer: o.answer } : {}),
    }),
    o.vis ?? pub,
    created,
    created,
    created,
  );
}

function spawned(db: Api['db'], id: string, child: string, parent: string, vis = pub): void {
  db.prepare(
    `INSERT INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
     VALUES (?, ?, ?, 'spawned_from', 0, ?, '2026-12-12T09:00:00.000Z', '2026-12-12T09:00:00.000Z')`,
  ).run(id, child, parent, vis);
}

/** A sleep question that grew into a loop of rewordings, and one unrelated question. */
function seedLoop(db: Api['db']): void {
  curiosity(db, 'Q0', 'How many years of a life go to sleep?', '2026-12-08T10:00:00.000Z', {
    status: 'answered',
    answer: 'Yes, about 26 years. The rest is detail.',
  });
  curiosity(db, 'Q1', 'Why do humans need so much sleep every night?', '2026-12-10T10:00:00.000Z', {
    topic: 'Q0',
  });
  curiosity(db, 'Q2', 'Why do humans need so much sleep at all?', '2026-12-11T10:00:00.000Z', {
    topic: 'Q0',
  });
  curiosity(db, 'Q3', 'Why do humans need this much sleep?', '2026-12-12T10:00:00.000Z', {
    status: 'open',
    topic: 'Q0',
  });
  curiosity(db, 'QX', 'Why is ice slippery?', '2026-12-12T10:00:00.000Z', { status: 'open' });
  // A rewording in another compartment: never joins the public loop.
  curiosity(db, 'QP', 'Why do humans need so much sleep, really?', '2026-12-12T11:00:00.000Z', {
    status: 'open',
    vis: priv,
  });
  spawned(db, 'S1', 'Q1', 'Q0');
  spawned(db, 'S2', 'Q2', 'Q1');
  spawned(db, 'S3', 'Q3', 'Q2');
}

describe('mind graph groupings', () => {
  it('shows a repeated question as one loop, on its newest open member, within one label', async () => {
    const s = await start();
    seedLoop(s.db);
    const g = (await (await s.get('/api/v1/mind/graph')).json()) as z.infer<typeof mindGraphSchema>;
    expect(mindGraphSchema.safeParse(g).success).toBe(true);
    const loop = g.loops?.find((l) => l.memberIds.includes('Q3'));
    expect(loop).toEqual({
      id: 'loop:Q1',
      count: 3,
      representativeId: 'Q3',
      memberIds: ['Q1', 'Q2', 'Q3'],
    });
    expect(g.loops?.some((l) => l.memberIds.includes('QP'))).toBe(false);
    expect(g.loops?.some((l) => l.memberIds.includes('QX'))).toBe(false);
    const topic = g.topics?.find((t) => t.id === 'Q0');
    expect(topic?.label).toBe('How many years of a life go to sleep?');
    expect(topic?.nodeIds).toEqual(['Q0', 'Q1', 'Q2', 'Q3']);
  });

  it('gives a node how she got here and the loop with its members, oldest first', async () => {
    const s = await start();
    seedLoop(s.db);
    const d = (await (await s.get('/api/v1/mind/nodes/Q3')).json()) as z.infer<
      typeof mindNodeDetailSchema
    >;
    expect(mindNodeDetailSchema.safeParse(d).success).toBe(true);
    expect(d.path?.map((p) => p.id)).toEqual(['Q0', 'Q1', 'Q2']);
    expect(d.path?.[0]?.found).toBe('Yes, about 26 years.');
    expect(d.loop?.count).toBe(3);
    expect(d.loop?.members.map((m) => m.id)).toEqual(['Q1', 'Q2', 'Q3']);
    const lone = (await (await s.get('/api/v1/mind/nodes/QX')).json()) as z.infer<
      typeof mindNodeDetailSchema
    >;
    expect(lone.loop).toBeUndefined();
    expect(lone.path).toEqual([]);
  });

  it('does not follow how she got here into a private question from a public one', async () => {
    const s = await start();
    curiosity(
      s.db,
      'P0',
      'A private question about Morgan and sleep?',
      '2026-12-10T10:00:00.000Z',
      {
        vis: priv,
      },
    );
    curiosity(s.db, 'P1', 'Why do cats sleep so much?', '2026-12-11T10:00:00.000Z');
    spawned(s.db, 'S9', 'P1', 'P0');
    const d = (await (await s.get('/api/v1/mind/nodes/P1')).json()) as z.infer<
      typeof mindNodeDetailSchema
    >;
    expect(d.path).toEqual([]);
  });
});

describe('attention: decided in place', () => {
  it('lists a request to talk with its facts, and a waiting post with its text', async () => {
    const s = await start();
    s.db
      .prepare(
        `INSERT INTO talk_applicants (person_id, discord_name, email, account_created_at, adult_confirmed_at, status, applied_at)
         VALUES ('discord:1000000000000000999', 'Robin', NULL, '2022-06-01T00:00:00.000Z', '2026-12-12T09:00:00.000Z', 'pending', '2026-12-12T09:00:00.000Z')`,
      )
      .run();
    s.db
      .prepare(
        `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin, person_id, run_id,
           created_at, updated_at, last_touched_at, phase)
         VALUES ('CT1', 'content', 'my first week on earth', '', 'review', NULL, '{}', ?, 'own_thought', NULL, NULL,
           '2026-12-12T08:00:00.000Z', '2026-12-12T08:00:00.000Z', '2026-12-12T08:00:00.000Z', 'active')`,
      )
      .run(pub);
    s.db
      .prepare(
        `INSERT INTO content_versions (id, node_id, n, author, body_json, hash, visibility_json, created_at)
         VALUES ('V1', 'CT1', 1, 'yuki', ?, 'h', ?, '2026-12-12T08:00:00.000Z')`,
      )
      .run(
        JSON.stringify({
          kind: 'post',
          platforms: ['x'],
          posts: [{ text: 'day one. gravity is louder than expected.' }],
          targetUrl: null,
          imageBrief: null,
        }),
        pub,
      );
    const a = (await (await s.get('/api/v1/attention')).json()) as z.infer<typeof attentionSchema>;
    expect(attentionSchema.safeParse(a).success).toBe(true);
    const req = a.items.find((i) => i.kind === 'talk_request');
    expect(req).toMatchObject({
      title: 'Let in Robin?',
      ref: { type: 'talk_applicant', id: 'discord:1000000000000000999' },
      show: {
        facts: [
          { label: 'Discord', value: 'Robin, 4 years old' },
          { label: '18+', value: 'confirmed' },
        ],
      },
    });
    const post = a.items.find((i) => i.id === 'content_review:CT1');
    expect(post?.show?.text).toBe('day one. gravity is louder than expected.');
  });
});
