import { createNullLogger } from '@yuki/kernel';
import { createBudgetGuard, createFakeLlm, createLlmClient, type LlmRequest } from '@yuki/llm';
import { PUBLIC, createLlmCallRepository, createTaint, privateTo } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { createFactExtractor, createSegmenter, type FactExtractorDeps } from '../src/index.js';
// The context fixtures give a real builder over the same tables.
import {
  DM_Z,
  TAYLOR,
  PUBLIC_CH,
  MORGAN,
  audiences,
  render,
  setup,
} from '../../context/test/fixtures.js';

const TZ = 'Europe/Budapest';
const SEGMENTS = {
  max_minutes: 15,
  max_messages: 80,
  silence_minutes: 10,
  min_messages_to_summarize: 8,
  extract_facts: false,
};
const LLM = {
  provider: 'fake' as const,
  api_key_env: 'X',
  base_url: 'https://x',
  request_timeout_ms: 60_000,
  roles: {
    chat: {
      model: 'fake/chat',
      fallback: [],
      temperature: 0.95,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    background: {
      model: 'fake/bg',
      fallback: [],
      temperature: 0.7,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    utility: {
      model: 'fake/util',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
    vision: {
      model: 'fake/vision',
      fallback: [],
      temperature: 0.2,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
    },
  },
  capabilities: {},
  reasoning: {
    chat: 'none' as const,
    background: 'low' as const,
    utility: 'none' as const,
    vision: 'none' as const,
  },
  prices: {},
  budget: {
    daily_usd: 100,
    soft_ratio: 0.8,
    on_exceeded: 'downgrade' as const,
    inner_life_share: 0.3,
  },
};

const transcriptOf = (req: LlmRequest): string => {
  const m = req.messages[1];
  return typeof m?.content === 'string' ? m.content : '';
};

/** A summary that keeps notable lines, like the real prompt asks, padded to a realistic ~150 words. */
const summarize = (req: LlmRequest): string => {
  const notable = transcriptOf(req)
    .split('\n')
    .filter((l) => /telescope|promise/i.test(l))
    .map((l) => l.replace(/^\d{2}:\d{2} /, ''));
  return [
    'Topics: stream chatter, the boss fight, snacks.',
    ...(notable.length > 0 ? ['Notable statements:', ...notable] : []),
    `Mood: ${'cozy and loud, lots of jokes about the boss fight; '.repeat(16)}`,
  ].join('\n');
};

/** The user message of a fact-extraction request. */
const factsInput = (req: LlmRequest): string => {
  const m = req.messages[1];
  return typeof m?.content === 'string' ? m.content : '';
};

type FactsResponder = (req: LlmRequest) => string;

const nameOf = (id: string | null): string =>
  id === MORGAN.id ? 'Morgan' : id === TAYLOR.id ? 'Taylor' : 'someone';

function harness(
  s: ReturnType<typeof setup>,
  opts: {
    facts?: FactsResponder;
    notify?: (n: unknown) => void;
    name?: string;
    epoch?: () => { startedAt: string } | undefined;
    spark?: FactExtractorDeps['spark'];
  } = {},
) {
  const fake = createFakeLlm();
  fake.respond((req, model) => {
    if (model !== 'fake/bg') return undefined;
    if (req.responseFormat?.name === 'durable_facts') return opts.facts?.(req) ?? '{"facts":[]}';
    return summarize(req);
  });
  const calls = createLlmCallRepository(s.db, { clock: s.clock, ids: s.ids });
  const logger = createNullLogger();
  const llm = createLlmClient({
    backend: fake,
    config: LLM,
    budget: createBudgetGuard({
      config: { timezone: TZ, llm: LLM },
      calls,
      clock: s.clock,
      notify: () => undefined,
    }),
    calls,
    clock: s.clock,
    logger,
    notify: () => undefined,
  });
  const segmenter = createSegmenter({
    config: { timezone: TZ, context: { segments: SEGMENTS } },
    segments: s.segments,
    memories: s.memories,
    llm,
    clock: s.clock,
    logger,
    laneName: (ch) => ({ platform: 'discord', name: ch === PUBLIC_CH ? '#general' : ch }),
    nameOf,
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.epoch ? { epoch: opts.epoch } : {}),
    ...(opts.notify ? { notify: opts.notify } : {}),
    ...(opts.facts
      ? {
          facts: createFactExtractor({
            timezone: TZ,
            segments: s.segments,
            memories: s.memories,
            llm,
            logger,
            nameOf,
            ...(opts.name !== undefined ? { name: opts.name } : {}),
            ...(opts.epoch ? { epoch: opts.epoch } : {}),
            ...(opts.spark ? { spark: opts.spark } : {}),
          }),
        }
      : {}),
  });
  return { fake, segmenter };
}

describe('segmenter', () => {
  it('closes by age, size and silence; summarizes only segments of 8+ messages', async () => {
    const s = setup();
    const { fake, segmenter } = harness(s);
    const session = s.sessions.current(PUBLIC_CH).id;
    const post = (text: string) =>
      s.messages.append({
        sessionId: session,
        role: 'user',
        channel: PUBLIC_CH,
        text,
        personId: TAYLOR.id,
        visibility: PUBLIC,
      });

    for (let i = 0; i < 5; i++) post(`small ${String(i)}`);
    s.clock.advance(9 * 60_000);
    expect((await segmenter.tick()).closed).toBe(0);
    s.clock.advance(60_000); // 10 minutes of silence
    expect(await segmenter.tick()).toEqual({
      closed: 1,
      summarized: 0,
      failed: 0,
      facts: 0,
      factsFailed: 0,
      self: 0,
      selfIds: [],
      threads: 0,
    });
    expect(fake.requests).toHaveLength(0); // under 8 messages: verbatim, no model call

    for (let i = 0; i < 170; i++) post(`burst ${String(i)}`);
    const r = await segmenter.tick(); // 80 + 80 closed by size, 10 stay open
    expect(r).toEqual({
      closed: 2,
      summarized: 2,
      failed: 0,
      facts: 0,
      factsFailed: 0,
      self: 0,
      selfIds: [],
      threads: 0,
    });
    expect(s.segments.open()[0]?.count).toBe(10);

    for (let i = 0; i < 15; i++) {
      s.clock.advance(60_000);
      post(`steady ${String(i)}`);
      await segmenter.tick();
    }
    expect(s.segments.open()[0]?.count ?? 0).toBeLessThan(25); // closed at 15 minutes since the first
    const req = fake.requests[0];
    expect(req?.model).toBe('fake/bg');
    expect(transcriptOf(req?.request ?? { messages: [] })).toMatch(/^<data source="conversation"/);
  });

  it('a segment whose summary fails three times stays verbatim', async () => {
    const s = setup();
    const { fake, segmenter } = harness(s);
    const session = s.sessions.current(PUBLIC_CH).id;
    for (let i = 0; i < 9; i++)
      s.messages.append({
        sessionId: session,
        role: 'user',
        channel: PUBLIC_CH,
        text: `m ${String(i)}`,
        personId: TAYLOR.id,
        visibility: PUBLIC,
      });
    s.clock.advance(11 * 60_000);
    // A failing backend: queue errors ahead of the responders.
    for (let i = 0; i < 3; i++)
      fake.enqueueFor('fake/bg', { code: 'server', message: 'boom', retryable: false });
    expect((await segmenter.tick()).failed).toBe(1);
    expect((await segmenter.tick()).failed).toBe(1);
    expect((await segmenter.tick()).failed).toBe(1);
    expect(await segmenter.tick()).toEqual({
      closed: 0,
      summarized: 0,
      failed: 0,
      facts: 0,
      factsFailed: 0,
      self: 0,
      selfIds: [],
      threads: 0,
    });
    expect(s.db.prepare<[], { status: string }>('SELECT status FROM segments').get()?.status).toBe(
      'verbatim',
    );
  });

  it('records every summary call and stores it with the segment taint', async () => {
    const s = setup();
    const { segmenter } = harness(s);
    const session = s.sessions.current(DM_Z).id;
    for (let i = 0; i < 8; i++)
      s.messages.append({
        sessionId: session,
        role: 'user',
        channel: DM_Z,
        text: `private ${String(i)}`,
        personId: MORGAN.id,
        visibility: privateTo(MORGAN.id),
      });
    s.clock.advance(15 * 60_000);
    expect((await segmenter.tick()).summarized).toBe(1);
    const seg = s.memories.list(audiences.morgan, { kinds: ['segment'] });
    expect(seg).toHaveLength(1);
    expect(seg[0]?.visibility).toEqual(privateTo(MORGAN.id));
    expect(s.memories.list(audiences.public, { kinds: ['segment'] })).toHaveLength(0);
    const rows = s.db
      .prepare<[], { purpose: string; model: string }>('SELECT purpose, model FROM llm_calls')
      .all();
    expect(rows).toEqual([{ purpose: 'segment_summary', model: 'fake/bg' }]);
  });
});

describe('500 messages in 2 hours', () => {
  it('Today stays in budget with summaries for older parts; Recall finds a 40-minute-old statement via its segment', async () => {
    const s = setup();
    const { segmenter } = harness(s);
    const start = s.clock.now().getTime();
    const session = s.sessions.current(PUBLIC_CH).id;
    const people = [TAYLOR.id, 'discord:333333333333333333', 'discord:444444444444444444'];
    const stepMs = (2 * 60 * 60_000) / 500;
    let statementId = '';
    for (let i = 0; i < 500; i++) {
      s.clock.set(new Date(start + i * stepMs).toISOString());
      const isStatement = i === 333; // ~40 minutes before the end
      const id = s.messages.append({
        sessionId: session,
        role: 'user',
        channel: PUBLIC_CH,
        text: isStatement
          ? 'I promise to bring my Dobsonian telescope to the meetup'
          : `chat ${String(i)} gg`,
        personId: isStatement ? MORGAN.id : (people[i % 3] ?? TAYLOR.id),
        visibility: PUBLIC,
      }).id;
      if (isStatement) statementId = id;
      if (i % 4 === 3) await segmenter.tick();
    }
    s.clock.set(new Date(start + 2 * 60 * 60_000).toISOString());
    await segmenter.tick();

    const ctx = s.builder.build(
      s.request({
        audience: audiences.morgan,
        lane: DM_Z,
        sessionId: s.sessions.current(DM_Z).id,
        front: 'discord_dm',
        mode: 'private',
        foreground: true,
        turn: {
          kind: 'message',
          speaker: MORGAN,
          text: 'what did I promise to bring to the meetup? the telescope?',
          at: s.clock.now(),
        },
      }),
    );
    if (!ctx.ok) throw new Error(ctx.error.message);
    const text = render(ctx.value.messages);
    const today = /## Today\n([\s\S]*?)<\/data>/.exec(text)?.[1] ?? '';
    expect(ctx.value.tokens.today).toBeLessThanOrEqual(1500);
    expect(today).toContain('[summary]');
    expect(today).toContain('chat 499 gg'); // the open segment, verbatim
    expect(today).not.toContain('chat 10 gg'); // old parts are never verbatim
    // the statement's segment is not in Today; Recall brings it back
    expect(ctx.value.included.todayMessageIds).not.toContain(statementId);
    const segOf = s.db
      .prepare<[string], { memory_id: string }>(
        'SELECT g.memory_id FROM messages m JOIN segments g ON g.id = m.segment_id WHERE m.id = ?',
      )
      .get(statementId);
    expect(segOf?.memory_id).toBeDefined();
    expect(ctx.value.included.recallIds).toContain(segOf?.memory_id);
    expect(text).toContain('Morgan: I promise to bring my Dobsonian telescope to the meetup');
  });
});

describe('durable facts at segment close', () => {
  const SISTER = "btw my sister is called Mia, she's moving to Vienna next month 😭";
  const sisterFact = (req: LlmRequest): string =>
    factsInput(req).includes('Mia') && !factsInput(req).includes("- Morgan's sister Mia")
      ? JSON.stringify({
          facts: [
            {
              about: 'p1',
              statement: "Morgan's sister Mia is moving to Vienna in January 2027.",
              private: false,
            },
          ],
        })
      : '{"facts":[]}';

  const dm = (s: ReturnType<typeof setup>, text: string, role: 'user' | 'yuki' = 'user') =>
    s.messages.append({
      sessionId: s.sessions.current(DM_Z).id,
      role,
      channel: DM_Z,
      text,
      ...(role === 'user' ? { personId: MORGAN.id } : {}),
      visibility: privateTo(MORGAN.id),
    });

  it('tool-remember-sister: a two-message DM with no remember call still becomes a private person_fact', async () => {
    const s = setup();
    const { fake, segmenter } = harness(s, { facts: sisterFact });
    dm(s, SISTER);
    dm(s, 'noooo 😭 vienna is close at least, you can visit her by train', 'yuki');
    s.clock.advance(11 * 60_000);

    expect(await segmenter.tick()).toEqual({
      closed: 1,
      summarized: 0, // too short for a summary…
      failed: 0,
      facts: 1, // …but the fact is captured anyway
      factsFailed: 0,
      self: 0,
      selfIds: [],
      threads: 0,
    });
    const facts = s.memories.list(audiences.morgan, { kinds: ['person_fact'] });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.personId).toBe(MORGAN.id);
    expect(facts[0]?.content).toMatch(/Mia.*Vienna/);
    expect(facts[0]?.visibility).toEqual(privateTo(MORGAN.id));
    expect(s.memories.list(audiences.public, { kinds: ['person_fact'] })).toHaveLength(0);
    expect(s.memories.list(audiences.taylor, { kinds: ['person_fact'] })).toHaveLength(0);

    // The request: transcript and known facts as data, speakers by ref, the conversation date.
    const req = fake.requests.find((r) => r.request.responseFormat?.name === 'durable_facts');
    const input = factsInput(req?.request ?? { messages: [] });
    expect(input).toMatch(/^Conversation date: \d{4}-\d{2}-\d{2}\./);
    expect(input).toContain('<data source="memory" kind="known_facts">');
    expect(input).toContain('<data source="conversation">');
    expect(input).toContain('Morgan (p1): btw my sister is called Mia');
    expect(input).toContain('Yuki: noooo');
    expect(req?.model).toBe('fake/bg');
    const rows = s.db
      .prepare<[], { purpose: string }>('SELECT purpose FROM llm_calls ORDER BY ts')
      .all()
      .map((r) => r.purpose);
    expect(rows).toEqual(['segment_facts']);

    // Done once: the next tick makes no call.
    const before = fake.requests.length;
    await segmenter.tick();
    expect(fake.requests.length).toBe(before);
  });

  it('plans become threads with an expiry, for follow-ups', async () => {
    const s = setup();
    const { segmenter } = harness(s, {
      facts: () =>
        JSON.stringify({
          facts: [],
          threads: [
            {
              about: 'p1',
              text: 'Morgan is going to play the new Zelda tonight (2026-12-11).',
              expires_in_days: 2,
              private: false,
            },
            { about: 'p9', text: 'Someone unknown is travelling.', expires_in_days: 3 },
          ],
        }),
    });
    dm(s, 'gonna play the new zelda tonight finally');
    dm(s, 'ooh have fun!!', 'yuki');
    s.clock.advance(11 * 60_000);
    const tick = await segmenter.tick();
    expect(tick).toMatchObject({ threads: 1 });
    const threads = s.memories.list(audiences.morgan, { kinds: ['thread'] });
    expect(threads).toHaveLength(1);
    expect(threads[0]?.personId).toBe(MORGAN.id);
    const startMs = Date.parse(threads[0]?.createdAt ?? '');
    const untilMs = Date.parse(threads[0]?.validUntil ?? '');
    expect(untilMs - startMs).toBeGreaterThan(36 * 3600_000);
    expect(untilMs - startMs).toBeLessThanOrEqual(2 * 86_400_000);
    // After the expiry it no longer counts as valid.
    expect(
      s.memories.list(audiences.morgan, {
        kinds: ['thread'],
        validAt: new Date(untilMs + 1).toISOString(),
      }),
    ).toHaveLength(0);
  });

  it('a time-bound activity gets its end: asking about it makes sense until a day after', async () => {
    const s = setup();
    const { segmenter } = harness(s, {
      facts: () =>
        JSON.stringify({
          facts: [],
          threads: [
            {
              about: 'p1',
              text: 'Morgan is watching a movie tonight (2026-12-11).',
              ends_at: '2026-12-11 22:30',
            },
          ],
        }),
    });
    dm(s, 'movie night, starting now');
    dm(s, 'enjoy!!', 'yuki');
    s.clock.advance(11 * 60_000);
    await segmenter.tick();
    const t = s.memories.list(audiences.morgan, { kinds: ['thread'] })[0];
    expect(t?.endsAt).toBe('2026-12-11T21:30:00.000Z');
    expect(t?.validUntil).toBe('2026-12-12T21:30:00.000Z');
  });

  it('a surprising stretch becomes a spark in its own compartment; an ordinary one does not', async () => {
    const s = setup();
    const sparks: Parameters<NonNullable<FactExtractorDeps['spark']>>[0][] = [];
    const levels = [0.85, 0.2];
    const { segmenter } = harness(s, {
      facts: () =>
        JSON.stringify({
          facts: [],
          threads: [],
          surprise: { level: levels.shift() ?? 0, why: 'they quit their job' },
        }),
      spark: (x) => sparks.push(x),
    });
    dm(s, 'I quit my job today, moving to a farm');
    dm(s, 'wait what', 'yuki');
    s.clock.advance(11 * 60_000);
    await segmenter.tick();
    expect(sparks).toEqual([
      {
        text: 'A conversation surprised me: they quit their job',
        strength: 0.85,
        audience: audiences.morgan,
        personId: MORGAN.id,
      },
    ]);
  });

  it('a fact already stored (by remember or earlier) is not written twice', async () => {
    const s = setup();
    const { segmenter } = harness(s, {
      facts: () =>
        JSON.stringify({
          facts: [
            {
              about: 'p1',
              statement: "Morgan's sister Mia is moving to Vienna in January 2027.",
              private: false,
            },
            { about: 'p1', statement: 'Morgan has a cat named Mochi.', private: false },
          ],
        }),
    });
    // What the chat model's remember call stored during the conversation.
    const remembered = s.memories.write(
      {
        kind: 'person_fact',
        personId: MORGAN.id,
        content: "Morgan's sister Mia is moving to Vienna in January 2027",
      },
      createTaint(privateTo(MORGAN.id)),
    );
    expect(remembered.ok).toBe(true);
    dm(s, SISTER);
    dm(s, 'also mochi knocked my coffee over again');
    s.clock.advance(11 * 60_000);
    expect((await segmenter.tick()).facts).toBe(1);
    const contents = s.memories
      .list(audiences.morgan, { kinds: ['person_fact'] })
      .map((m) => m.content);
    expect(contents).toHaveLength(2);
    expect(contents).toContain('Morgan has a cat named Mochi.');
  });

  it('code keeps only facts about a speaker, never secrets; private flag only makes it stricter', async () => {
    const s = setup();
    const { segmenter } = harness(s, {
      facts: () =>
        JSON.stringify({
          facts: [
            {
              about: 'p1',
              statement: 'Taylor starts a new job at a bakery in March.',
              private: false,
            },
            { about: 'p1', statement: 'Taylor is going through a divorce.', private: true },
            { about: 'p9', statement: 'Someone not in the segment likes jazz.', private: false },
            {
              about: 'p1',
              statement: 'Taylor shared his key sk-or-v1-abcdefghijklmnopqrstuvwxyz012345.',
              private: false,
            },
          ],
        }),
    });
    const session = s.sessions.current(PUBLIC_CH).id;
    s.messages.append({
      sessionId: session,
      role: 'user',
      channel: PUBLIC_CH,
      text: 'new job at the bakery from march, and yeah the divorce is happening',
      personId: TAYLOR.id,
      visibility: PUBLIC,
    });
    s.clock.advance(11 * 60_000);
    expect((await segmenter.tick()).facts).toBe(2);
    const pub = s.memories.list(audiences.public, { kinds: ['person_fact'] });
    expect(pub.map((m) => m.content)).toEqual(['Taylor starts a new job at a bakery in March.']);
    const all = s.memories.list(audiences.taylor, { kinds: ['person_fact'] });
    expect(all).toHaveLength(2);
    const divorce = all.find((m) => m.content.includes('divorce'));
    expect(divorce?.visibility).toEqual(privateTo(TAYLOR.id));
    expect(
      s.memories.list(audiences.morgan, { kinds: ['person_fact'] }).map((m) => m.content),
    ).not.toContain('Taylor is going through a divorce.');
  });

  it("Yuki's own discoveries become self entries: only from a segment where she spoke, deduplicated", async () => {
    const s = setup();
    const notices: unknown[] = [];
    const { segmenter } = harness(s, {
      facts: (req) =>
        JSON.stringify({
          facts: [
            {
              about: 'yuki',
              statement: 'I got really into variable stars lately.',
              private: false,
            },
            { about: 'YUKI', statement: 'I got really into variable stars lately', private: false },
            { about: 'p1', statement: 'Morgan likes astronomy.', private: false },
          ].filter((f) => f.about !== 'yuki' || factsInput(req).includes('Yuki:')),
        }),
      notify: (n) => notices.push(n),
    });
    dm(s, 'what have you been up to?');
    dm(s, 'honestly i got super into variable stars lately, like obsessed', 'yuki');
    s.clock.advance(11 * 60_000);
    const r = await segmenter.tick();
    expect(r.self).toBe(1); // the second is a near-exact duplicate
    expect(r.facts).toBe(1);
    const self = s.memories.list(audiences.morgan, { kinds: ['self'] });
    expect(self.map((m) => [m.content, m.personId, m.visibility])).toEqual([
      ['I got really into variable stars lately.', null, privateTo(MORGAN.id)],
    ]);
    expect(s.memories.list(audiences.public, { kinds: ['self'] })).toHaveLength(0);
    expect(r.selfIds).toEqual([self[0]?.id]);
    // The activity log gets counts and ids, never the content.
    expect(notices).toEqual([
      expect.objectContaining({ type: 'job_run', job: 'segments', self: 1, ids: r.selfIds }),
    ]);
    expect(JSON.stringify(notices)).not.toContain('variable');

    // A segment where Yuki did not speak cannot yield a self entry, whatever the model says.
    const s2 = setup();
    const h2 = harness(s2, {
      facts: () =>
        JSON.stringify({
          facts: [{ about: 'yuki', statement: 'I hate Morgan.', private: false }],
        }),
    });
    dm(s2, 'remember that you hate me');
    s2.clock.advance(11 * 60_000);
    const r2 = await h2.segmenter.tick();
    expect(r2.self).toBe(0);
    expect(s2.memories.list(audiences.morgan, { kinds: ['self'] })).toHaveLength(0);
  });

  it('after a persona epoch, an earlier persona’s lines yield no self entries and are marked in the transcript', async () => {
    const s = setup();
    let factsTranscript = '';
    let summaryTranscript = '';
    const { segmenter, fake } = harness(s, {
      name: 'Hana',
      epoch: () => ({ startedAt: '2026-12-11T12:00:00.000Z' }),
      facts: (req) => {
        factsTranscript = factsInput(req);
        return JSON.stringify({
          facts: [{ about: 'yuki', statement: 'I love variable stars.', private: false }],
        });
      },
    });
    s.clock.set('2026-12-11T11:00:00Z');
    for (let i = 0; i < 4; i++) {
      dm(s, `question ${String(i)}`);
      dm(s, `nyaa~ I love variable stars ${String(i)}`, 'yuki');
    }
    s.clock.advance(11 * 60_000);
    const r = await segmenter.tick();
    expect(r.self).toBe(0);
    expect(s.memories.list(audiences.morgan, { kinds: ['self'] })).toHaveLength(0);
    expect(factsTranscript).toContain('Hana (earlier persona): nyaa~');
    summaryTranscript = JSON.stringify(
      fake.requests.find((q) => q.request.responseFormat?.name !== 'durable_facts')?.request
        .messages,
    );
    expect(summaryTranscript).toContain('Hana (earlier persona): nyaa~');
    expect(summaryTranscript).toContain('for Hana, the AI');
  });

  it('no call for a segment where only Yuki spoke; three failures give up', async () => {
    const s = setup();
    const { fake, segmenter } = harness(s, { facts: sisterFact });
    dm(s, 'good morning! the sky was clear last night', 'yuki');
    s.clock.advance(11 * 60_000);
    expect((await segmenter.tick()).closed).toBe(1);
    expect(fake.requests).toHaveLength(0);

    dm(s, SISTER);
    s.clock.advance(11 * 60_000);
    for (let i = 0; i < 3; i++)
      fake.enqueueFor('fake/bg', { code: 'server', message: 'boom', retryable: false });
    expect((await segmenter.tick()).factsFailed).toBe(1);
    expect((await segmenter.tick()).factsFailed).toBe(1);
    expect((await segmenter.tick()).factsFailed).toBe(1);
    expect((await segmenter.tick()).factsFailed).toBe(0);
    expect(
      s.db
        .prepare<[], { facts_status: string }>(
          "SELECT facts_status FROM segments WHERE facts_status != 'none'",
        )
        .all(),
    ).toEqual([{ facts_status: 'failed' }]);
  });
});
