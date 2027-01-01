import { createFakeClock, createNullLogger, unwrap } from '@yuki/kernel';
import {
  createJobRepository,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
  type Audience,
  type MindNode,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createHeartbeat,
  type BackgroundRun,
  type HeartbeatLogEntry,
  type HeartbeatNotice,
  type HeartbeatDeps,
  heartbeatBalance,
  pickPromise,
  type Initiative,
  type OpenPromise,
  type OutreachPlan,
} from '../src/index.js';

type RunCall = Parameters<BackgroundRun>[0];
const NOW = '2026-12-12T09:13:00Z';

function harness(opts: {
  reply?: string;
  toolCalls?: { name: string; ok: boolean }[];
  throws?: boolean;
  promises?: OpenPromise[];
  config?: Partial<{ initiative_min_hours: number; imbalance_warn_share: number }>;
  threads?: { id: string; text: string }[];
  share?: { id: string; item: string; why: string };
  people?: {
    id: string;
    name: string;
    hoursSinceLastMessage: number;
    lastHeardAt?: string;
    busyUntilMs?: number;
  }[];
  quiet?: boolean;
  taint?: Audience;
  habits?: HeartbeatDeps['habits'];
  content?: HeartbeatDeps['content'];
}) {
  const clock = createFakeClock('2026-12-12T09:13:00Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const jobs = createJobRepository(db, { clock });
  const runs: RunCall[] = [];
  const today: { text: string; audience: Audience }[] = [];
  const notices: HeartbeatNotice[] = [];
  const submitted: { person: string; hour: string; hint?: string; hintVisibility?: unknown }[] = [];
  const plans: (OutreachPlan | undefined)[] = [];
  const usedShares: string[] = [];
  const marked: string[] = [];
  const initiative: Initiative = {
    submit(person, hour, hint, plan) {
      submitted.push({
        person,
        hour,
        ...(hint ? { hint: hint.text, hintVisibility: hint.visibility } : {}),
      });
      plans.push(plan);
      return 'ev';
    },
  };
  const hb = createHeartbeat({
    config: {
      timezone: 'Europe/Budapest',
      heartbeat: { initiative_min_hours: 2, imbalance_warn_share: 0.7, ...opts.config },
      promises: { heartbeat_gap_hours: 6, heartbeat_max_share: 0.34 },
    },
    jobs,
    people: () => opts.people ?? [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 5 }],
    openPromises: () => opts.promises ?? [],
    markPromiseHeartbeat: (id) => marked.push(id),
    ...(opts.habits ? { habits: opts.habits } : {}),
    ...(opts.content ? { content: opts.content } : {}),
    initiative,
    openThreads: () => opts.threads ?? [],
    sharePool: {
      next: () => (opts.share && !usedShares.includes(opts.share.id) ? opts.share : undefined),
      markUsed: (id) => usedShares.push(id),
    },
    outreach: { share_max_ratio: 0.25, share_window: 4, checkin_after_hours: 6 },
    proactive: {
      inQuietHours: () => opts.quiet === true,
      conversationActiveMinutes: 15,
      minGapMinutes: 60,
    },
    run: (input) => {
      runs.push(input);
      if (opts.throws === true) return Promise.reject(new Error('model down'));
      return Promise.resolve({
        runId: 'R1',
        outcome: 'replied',
        ...(opts.reply !== undefined ? { reply: opts.reply } : {}),
        toolCalls: opts.toolCalls ?? [],
        taint: opts.taint ?? PUBLIC,
      });
    },
    writeToday: (text, audience) => today.push({ text, audience }),
    notify: (n) => notices.push(n),
    clock,
    random: () => 0.3,
    logger: createNullLogger(),
  });
  return { hb, runs, today, notices, submitted, plans, usedShares, jobs, clock, marked };
}

describe('promise heartbeats and the balance', () => {
  const now = Date.parse('2026-12-12T12:00:00Z');
  const ago = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const log = (groups: HeartbeatLogEntry['group'][]): HeartbeatLogEntry[] =>
    groups.map((group, i) => ({ at: ago(i + 1), kind: group, group }));
  const cfg = { heartbeat_gap_hours: 6, heartbeat_max_share: 0.34 };
  const p: OpenPromise = { id: 'P', content: 'x', person: null };

  it('lets the first heartbeat of a day go to a promise, then about one in three', () => {
    expect(pickPromise([p], [], now, cfg)?.id).toBe('P');
    expect(pickPromise([p], log(['promise']), now, cfg)).toBeUndefined();
    expect(pickPromise([p], log(['promise', 'roam', 'inner', 'rest', 'roam']), now, cfg)?.id).toBe(
      'P',
    );
    // A day-old heartbeat no longer counts.
    expect(
      pickPromise([p], [{ at: ago(25), kind: 'promise', group: 'promise' }], now, cfg)?.id,
    ).toBe('P');
  });

  it('calls a kind dominant above the share, with enough heartbeats', () => {
    const b = heartbeatBalance(log(['rest', 'rest', 'rest', 'rest', 'rest', 'roam']), now, 0.7);
    expect(b).toEqual({
      total: 6,
      counts: { promise: 0, roam: 1, inner: 0, rest: 5, outreach: 0 },
      dominant: { kind: 'rest', percent: 83 },
    });
    expect(heartbeatBalance(log(['rest', 'rest', 'rest']), now, 0.7).dominant).toBeNull();
    expect(
      heartbeatBalance(log(['rest', 'rest', 'rest', 'roam', 'roam', 'inner']), now, 0.7).dominant,
    ).toBeNull();
  });

  it('counts outreach checks apart: they never make rest look dominant', () => {
    const outreach = Array.from({ length: 8 }, (_, i) => ({
      at: ago(i + 1),
      kind: 'outreach',
      group: 'rest' as const,
    }));
    const b = heartbeatBalance(
      [...outreach, ...log(['roam', 'inner', 'promise', 'roam', 'inner', 'rest'])],
      now,
      0.7,
    );
    expect(b.counts).toEqual({ promise: 1, roam: 2, inner: 2, rest: 1, outreach: 8 });
    expect(b.total).toBe(14);
    expect(b.dominant).toBeNull();
  });
});

describe('the outreach check', () => {
  it('leaves a today line for what it did and an outreach decision with a reason', async () => {
    const h = harness({
      reply:
        'did stuff\n{"today": "read about comets, they are weirder than I thought", "shared": false, "reason": "nothing to share yet", "hint": null}',
      toolCalls: [
        { name: 'web_fetch', ok: true },
        { name: 'web_fetch', ok: true },
        { name: 'notes_write', ok: true },
      ],
    });
    await h.hb.job({ kind: 'outreach' });
    expect(h.today).toEqual([
      {
        text: 'read about comets, they are weirder than I thought [web_fetch×2, notes_write]',
        audience: PUBLIC,
      },
    ]);
    expect(h.runs[0]?.excludeTools).toEqual(['today_log', 'send_message']);
    expect(h.runs[0]?.instruction).not.toContain('today_log');
    const state = h.jobs.get('heartbeat')?.state as {
      outreach: { decision: string; reason: string }[];
    };
    expect(state.outreach.at(-1)).toMatchObject({
      decision: 'none',
      reason: 'nothing to share yet',
    });
    expect(h.notices).toContainEqual({
      type: 'outreach_decision',
      runId: 'R1',
      hour: '2026-12-12T10',
      decision: 'none',
      pooled: false,
      count: 1,
    });
    expect(h.submitted).toEqual([]);
  });

  it('names an item of her content hub to the owner once, through the content kind', async () => {
    const notified: string[] = [];
    const item = { id: 'C1', title: 'Low tide post', status: 'review' };
    const content = {
      offer: (person: string) =>
        person === 'discord:1' && !notified.includes(item.id) ? item : undefined,
      notified: (id: string) => {
        notified.push(id);
      },
    };
    const reply =
      '{"today": "-", "reason": "r", "outreach": {"person": "Morgan", "kind": "content", "reason": "my draft is ready"}}';
    const h = harness({
      reply,
      content,
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 5 }],
    });
    await h.hb.job({ kind: 'outreach' });
    // The public run sees only that something waits; the item travels with the request.
    expect(h.runs[0]?.instruction).toContain('something in your content hub waits for them');
    expect(h.runs[0]?.instruction).not.toContain('Low tide post');
    expect(h.plans).toEqual([{ kind: 'content', content: item }]);
    expect(notified).toEqual(['C1']);
    // Named once: the next check has nothing to name and falls back to a check-in.
    h.clock.advance(3 * 3_600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[1]?.instruction).not.toContain('content hub waits');
    expect(h.plans.at(-1)).toEqual({ kind: 'check_in' });
  });

  it('never records an activity without a tool record: a run without tools leaves no today line', async () => {
    const invented = harness({
      reply:
        '{"today": "went for a long walk and read three articles about Saturn", "shared": false, "reason": "quiet"}',
      toolCalls: [{ name: 'web_fetch', ok: false }],
    });
    await invented.hb.job({ kind: 'outreach' });
    expect(invented.today).toEqual([]);

    const silent = harness({ reply: 'hmm' });
    await silent.hb.job({ kind: 'outreach' });
    expect(silent.today).toEqual([]);
    const s2 = silent.jobs.get('heartbeat')?.state as { outreach: { reason: string }[] };
    expect(s2.outreach.at(-1)?.reason).toBe('no reason given');

    const pooled = harness({
      reply:
        '{"today": "kept the comet piece for Morgan", "pooled": true, "reason": "he likes space"}',
      toolCalls: [{ name: 'share_later', ok: true }],
    });
    await pooled.hb.job({ kind: 'outreach' });
    expect(pooled.today[0]?.text).toBe('kept the comet piece for Morgan [share_later]');
    const state = pooled.jobs.get('heartbeat')?.state as {
      outreach: { decision: string; pooled: boolean }[];
    };
    expect(state.outreach.at(-1)).toMatchObject({ decision: 'none', pooled: true });
  });

  it('background runs never message anyone: send_message is not offered', async () => {
    const h = harness({ reply: '{"today": "t"}' });
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[0]?.excludeTools).toContain('send_message');
    expect(h.runs[0]?.instruction).toContain('share_later');
  });

  it('outreach: her follow_up takes the open thread, once per thread; then it becomes a check-in', async () => {
    const choose = (kind: string) =>
      `{"today": "t", "outreach": {"person": "Morgan", "kind": "${kind}", "reason": "wanted to know"}}`;
    const one = harness({
      reply: choose('follow_up'),
      threads: [{ id: 'T1', text: 'Morgan is going to play the new game tonight (2026-12-11).' }],
    });
    await one.hb.job({ kind: 'outreach' });
    expect(one.plans[0]).toEqual({
      kind: 'follow_up',
      thread: { id: 'T1', text: 'Morgan is going to play the new game tonight (2026-12-11).' },
    });
    // The thread text is private to Morgan and the run may be public: only a count is in the prompt.
    expect(one.runs[0]?.instruction).toContain('1 open thread you have not followed up');
    expect(one.runs[0]?.instruction).not.toContain('new game');
    // Two hours later the same choice: the thread was followed up, so code makes it a check-in.
    await one.clock.advanceAsync(2 * 3600_000);
    await one.hb.job({ kind: 'outreach' });
    expect(one.plans[1]).toEqual({ kind: 'check_in' });
    expect(one.notices).toContainEqual(
      expect.objectContaining({
        type: 'outreach_decision',
        decision: 'outreach',
        kind: 'check_in',
        rule: 'no_open_thread',
      }),
    );
    const state = one.jobs.get('heartbeat')?.state as {
      outreach_kinds: Record<string, { kind: string; ref?: string }[]>;
    };
    expect(state.outreach_kinds['discord:1']?.map((e) => [e.kind, e.ref])).toEqual([
      ['follow_up', 'T1'],
      ['check_in', undefined],
    ]);
  });

  it('outreach: a share takes the pool item and the share rule holds (never two in a row)', async () => {
    const h = harness({
      reply:
        '{"today": "t", "outreach": {"person": "morgan", "kind": "share", "reason": "comets"}}',
      share: { id: 'S1', item: 'a comet article', why: 'they like space' },
    });
    await h.hb.job({ kind: 'outreach' });
    expect(h.plans[0]).toEqual({
      kind: 'share',
      share: { id: 'S1', item: 'a comet article', why: 'they like space' },
    });
    expect(h.usedShares).toEqual(['S1']);
    // The pool item is gone and the last outreach was a share: share is not offered, a choice of it becomes a check-in.
    await h.clock.advanceAsync(2 * 3600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[1]?.instruction).toContain('You may choose: check_in, ask_opinion.');
    expect(h.plans[1]).toEqual({ kind: 'check_in' });
    expect(h.notices).toContainEqual(expect.objectContaining({ rule: 'share_rule' }));
  });

  it('with no open threads after 8 hours of silence it offers a check-in and sends one', async () => {
    const h = harness({
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 8 }],
      reply:
        'nothing to do\n{"today": "rested", "reason": "nothing found", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "we have not talked since the morning"}}',
    });
    expect(await h.hb.job({ kind: 'outreach' })).toBe('outreach_check');
    const prompt = h.runs[0]?.instruction ?? '';
    expect(prompt).toContain('Outreach: decide whether to write to someone now');
    expect(prompt).toContain(
      '- Morgan: last talked about 8 h ago; no open threads. You may choose: check_in, ask_opinion.',
    );
    expect(prompt).toContain('It has been about 8 hours: a short check_in or ask_opinion');
    expect(prompt).toContain('"outreach": {"person"');
    expect(h.submitted).toEqual([
      {
        person: 'discord:1',
        hour: '2026-12-12T10',
        hint: 'we have not talked since the morning',
        hintVisibility: PUBLIC,
      },
    ]);
    expect(h.plans).toEqual([{ kind: 'check_in' }]);
    expect(h.notices).toContainEqual({
      type: 'outreach_decision',
      runId: 'R1',
      hour: '2026-12-12T10',
      decision: 'outreach',
      pooled: false,
      count: 1,
      person: 'discord:1',
      kind: 'check_in',
    });
    const state = h.jobs.get('heartbeat')?.state as { outreach: Record<string, unknown>[] };
    expect(state.outreach.at(-1)).toMatchObject({
      decision: 'outreach',
      kind: 'check_in',
      outreach_reason: 'we have not talked since the morning',
    });
  });

  it('leans harder after twice the check-in hours, and not at all before them', async () => {
    const long = harness({
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 13 }],
    });
    await long.hb.job({ kind: 'outreach' });
    expect(long.runs[0]?.instruction).toContain('A friend would have said something by now');
    const short = harness({
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 3 }],
    });
    await short.hb.job({ kind: 'outreach' });
    expect(short.runs[0]?.instruction).toContain('Morgan: last talked about 3 h ago');
    expect(short.runs[0]?.instruction).not.toContain('It has been about');
  });

  it('code refuses outreach to someone not offered: a live conversation, quiet hours, an unknown name', async () => {
    const choice =
      '{"today": "t", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "hi"}}';
    const live = harness({
      reply: choice,
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 0.1 }],
    });
    await live.hb.job({ kind: 'outreach' });
    expect(live.runs[0]?.instruction).toContain(
      'No one this hour: Morgan (you are talking with them right now).',
    );
    expect(live.submitted).toEqual([]);
    expect(live.notices).toContainEqual(
      expect.objectContaining({ decision: 'rejected', rule: 'conversation_active', count: 0 }),
    );

    const quiet = harness({ reply: choice, quiet: true });
    await quiet.hb.job({ kind: 'outreach' });
    expect(quiet.submitted).toEqual([]);
    expect(quiet.notices).toContainEqual(expect.objectContaining({ rule: 'quiet_hours' }));

    const recent = harness({
      reply: choice,
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 1 }],
    });
    await recent.hb.job({ kind: 'outreach' });
    expect(recent.submitted).toEqual([]);
    expect(recent.notices).toContainEqual(expect.objectContaining({ rule: 'talked_recently' }));

    // Doing something they told her about (an activity thread): not offered until it ends.
    const busy = harness({
      reply: choice,
      people: [
        {
          id: 'discord:1',
          name: 'Morgan',
          hoursSinceLastMessage: 5,
          busyUntilMs: Date.parse('2026-12-12T12:00:00Z'),
        },
      ],
    });
    await busy.hb.job({ kind: 'outreach' });
    expect(busy.submitted).toEqual([]);
    expect(busy.notices).toContainEqual(expect.objectContaining({ rule: 'busy' }));
    expect(busy.runs[0]?.instruction).toContain('until about');

    const unknown = harness({
      reply: '{"today": "t", "outreach": {"person": "Taylor", "kind": "check_in"}}',
    });
    await unknown.hb.job({ kind: 'outreach' });
    expect(unknown.submitted).toEqual([]);
    expect(unknown.notices).toContainEqual(expect.objectContaining({ rule: 'unknown_person' }));

    const nobody = harness({ people: [] });
    await nobody.hb.job({ kind: 'outreach' });
    expect(nobody.runs[0]?.instruction).toContain('There is no one you can write to first.');
  });

  it('the minimum gap counts from her last outreach', async () => {
    const h = harness({
      reply: '{"today": "t", "outreach": {"person": "Morgan", "kind": "ask_opinion"}}',
    });
    await h.hb.job({ kind: 'outreach' });
    expect(h.plans).toEqual([{ kind: 'ask_opinion' }]);
    await h.clock.advanceAsync(30 * 60_000);
    // Half an hour later the gap blocks Morgan.
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[1]?.instruction).toContain('you wrote to them first 30 min ago');
    expect(h.plans).toHaveLength(1);
  });

  it('sees whether her last outreach was answered, and waits after two unanswered in a row until they write', async () => {
    const morgan: {
      id: string;
      name: string;
      hoursSinceLastMessage: number;
      lastHeardAt?: string;
    } = {
      id: 'discord:1',
      name: 'Morgan',
      hoursSinceLastMessage: 5,
      lastHeardAt: '2026-12-12T04:00:00Z',
    };
    const h = harness({
      reply: '{"today": "t", "outreach": {"person": "Morgan", "kind": "check_in"}}',
      people: [morgan],
    });
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[0]?.instruction).not.toContain('your last message to them');
    expect(h.runs[0]?.instruction).toContain('If your last message to someone is still unanswered');
    await h.clock.advanceAsync(2 * 3_600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[1]?.instruction).toContain(
      'your last message to them (check_in, about 2 h ago) is still unanswered',
    );
    expect(h.plans).toHaveLength(2);
    // Two unanswered in a row: no more outreach until they write.
    await h.clock.advanceAsync(2 * 3_600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[2]?.instruction).toContain(
      'your last 2 messages to them are still unanswered: wait until they write',
    );
    expect(h.plans).toHaveLength(2);
    expect(h.notices.at(-2)).toMatchObject({
      type: 'outreach_decision',
      decision: 'rejected',
      rule: 'unanswered',
    });
    // They write: offered again, and the last one counts as answered.
    morgan.lastHeardAt = h.clock.now().toISOString();
    await h.clock.advanceAsync(2 * 3_600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.runs[3]?.instruction).toContain(
      'your last message to them (check_in, about 4 h ago) was answered',
    );
    expect(h.plans).toHaveLength(3);
  });

  it('a dominant kind of background job is reported once a day', async () => {
    const h = harness({ reply: '{"today": "t"}' });
    const at = (hoursAgo: number) => new Date(Date.parse(NOW) - hoursAgo * 3_600_000).toISOString();
    // Seven promise steps in the last day.
    h.jobs.saveState('heartbeat', {
      kinds_log: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
        at: at(n),
        kind: 'promise',
        group: 'promise',
      })),
    });
    await h.hb.job({ kind: 'outreach' });
    expect(h.notices).toContainEqual({
      type: 'heartbeat_imbalance',
      kind: 'promise',
      percent: 100,
      total: 8,
    });
    h.clock.advance(3_600_000);
    await h.hb.job({ kind: 'outreach' });
    expect(h.notices.filter((n) => n.type === 'heartbeat_imbalance')).toHaveLength(1);
  });

  it('her reason goes with the request labelled by the run taint; a failed run sends nothing', async () => {
    const priv = harness({
      reply:
        '{"today": "t", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "about Taylor"}}',
      taint: privateTo('discord:2'),
    });
    await priv.hb.job({ kind: 'outreach' });
    // The initiative drops a hint the recipient may not see (initiative.test.ts); the label travels with it.
    expect(priv.submitted[0]).toMatchObject({
      person: 'discord:1',
      hint: 'about Taylor',
      hintVisibility: privateTo('discord:2'),
    });
    const failing = harness({ throws: true });
    await expect(failing.hb.job({ kind: 'outreach' })).rejects.toThrow('model down');
    expect(failing.submitted).toEqual([]);
    expect(failing.notices).toContainEqual(expect.objectContaining({ type: 'heartbeat' }));
  });
});

describe('a habit job', () => {
  const habit = (data: Record<string, unknown>, title = 'Sky watching'): MindNode => ({
    id: 'H1',
    type: 'habit',
    title,
    body: 'Look up the sky.',
    status: 'active',
    score: 0.6,
    data,
    visibility: PUBLIC,
    origin: 'own_thought',
    personId: null,
    runId: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastTouchedAt: NOW,
  });

  it('a habit of her own is the task, its run is recorded and rated from what she did only', async () => {
    const ran: string[] = [];
    const rated: { id: string; did: string }[] = [];
    const h = harness({
      reply: '{"today": "looked at Jupiter", "reason": "x", "outreach": {"kind": "none"}}',
      toolCalls: [{ name: 'web_search', ok: true }],
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 5 }],
      habits: {
        ran: (id) => ran.push(id),
        rate: (id, _a, did) => {
          rated.push({ id, did });
          return Promise.resolve('enjoyed');
        },
      },
    });
    expect(
      await h.hb.job({
        kind: 'habit',
        habit: habit({ task: 'Look up tonight’s sky and note one thing.' }),
      }),
    ).toBe('habit H1');
    expect(h.runs[0]?.instruction).not.toContain('Outreach');
    expect(h.submitted).toEqual([]);
    expect(h.runs[0]?.instruction).toContain(
      'a habit of yours ("Sky watching"): Look up tonight’s sky',
    );
    expect(ran).toEqual(['H1']);
    expect(rated).toEqual([{ id: 'H1', did: 'looked at Jupiter (tools: web_search)' }]);
    expect(rated[0]?.did).not.toContain('Morgan');
  });

  it('a built-in habit runs its activity, private to the person for people threads', async () => {
    const builtin = harness({ reply: '{"today": "x"}' });
    expect(
      await builtin.hb.job({
        kind: 'habit',
        habit: habit({ builtin: 'connect_two_notes', task: '' }, 'connect two notes'),
      }),
    ).toBe('habit connect_two_notes');
    expect(builtin.runs[0]?.instruction).toContain('Inner time: Pick two of your notes');
    expect(builtin.runs[0]?.audience).toEqual(PUBLIC);
    const people = harness({ reply: '{"today": "x"}' });
    await people.hb.job({
      kind: 'habit',
      habit: habit({ builtin: 'people_threads', task: '' }, 'people threads'),
    });
    expect(people.runs[0]?.audience).toEqual(privateTo('discord:1'));
    expect(people.runs[0]?.excludeTools).toEqual(['today_log', 'send_message', 'notes_write']);
  });
});

describe('promise steps and the abort signal', () => {
  it('the outreach check carries the outreach step and acts on her choice; a promise or habit step does not', async () => {
    const out = harness({
      reply:
        '{"today": "x", "reason": "x", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "it has been a while"}}',
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 9 }],
    });
    expect(await out.hb.job({ kind: 'outreach' })).toBe('outreach_check');
    expect(out.runs[0]?.instruction).toContain('2. Outreach');
    expect(out.submitted.map((x) => x.person)).toEqual(['discord:1']);

    const promise = harness({
      reply: '{"today": "x", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "x"}}',
    });
    expect(
      await promise.hb.job({
        kind: 'promise',
        promise: { id: 'P1', content: 'Find the tide table', person: null },
      }),
    ).toBe('promise_step');
    expect(promise.runs[0]?.instruction).toContain('Open promise (id P1)');
    expect(promise.runs[0]?.instruction).not.toContain('Outreach');
    // Her outreach line in a promise step is ignored: only the outreach check sends requests.
    expect(promise.submitted).toEqual([]);
    expect(promise.marked).toEqual(['P1']);
  });

  it('a promise step runs in the compartment of its person, names its id, and cannot write public notes', async () => {
    const h = harness({
      reply: '{"today": "read the lyrics", "shared": false, "reason": "done quietly"}',
    });
    expect(
      await h.hb.job({
        kind: 'promise',
        promise: {
          id: 'P1',
          content: 'read the lyrics of the new album',
          person: { id: 'discord:1', name: 'Morgan' },
        },
      }),
    ).toBe('promise_step');
    expect(h.runs[0]?.instruction).toContain(
      'Open promise (id P1): "read the lyrics of the new album"',
    );
    expect(h.runs[0]?.instruction).toContain('promise_done and id P1');
    expect(h.runs[0]?.instruction).toContain('promise_update, id P1, status waiting_on_other');
    expect(h.runs[0]?.excludeTools).toEqual(['today_log', 'send_message', 'notes_write']);
    expect(h.runs[0]?.audience).toEqual(privateTo('discord:1'));
    expect(h.marked).toEqual(['P1']);
  });

  it('a commitment step works on the mind node itself: its id, its compartment, the tool that finishes it', async () => {
    const h = harness({ reply: '{"today": "made the list"}' });
    expect(
      await h.hb.job({
        kind: 'commitment',
        commitment: {
          id: 'C9',
          what: 'a list of ten sci-fi books',
          due: 'in 23 h (13:00)',
          audience: privateTo('discord:1'),
          person: { id: 'discord:1', name: 'Morgan' },
        },
      }),
    ).toBe('commitment_step');
    const run = h.runs[0];
    expect(run?.instruction).toContain(
      'Your promise to Morgan (id C9): "a list of ten sci-fi books", due in 23 h (13:00).',
    );
    expect(run?.instruction).toContain('commitment_fulfil with id C9');
    expect(run?.instruction).toContain('ask_owner and blocks C9');
    expect(run?.commitmentId).toBe('C9');
    expect(run?.audience).toEqual(privateTo('discord:1'));
    expect(run?.excludeTools).toEqual(['today_log', 'send_message', 'notes_write']);
    // A commitment new in the mind has no promise row to mark; a mirrored one has.
    expect(h.marked).toEqual([]);
    await h.hb.job({
      kind: 'commitment',
      commitment: { id: 'P2', what: 'x', audience: PUBLIC, legacyPromiseId: 'P2' },
    });
    expect(h.marked).toEqual(['P2']);
    expect(h.runs[1]?.excludeTools).toEqual(['today_log', 'send_message']);
  });

  it('a promise step sees the habits she keeps: a promise to make one that exists is done, never "a public moment"', async () => {
    const kept: MindNode = {
      id: 'H7',
      type: 'habit',
      title: 'Daily content picks',
      body: 'Collect post ideas and follow candidates.',
      status: 'active',
      score: 0.6,
      data: { task: 'Collect post ideas and follow candidates.', every_hours: 24 },
      visibility: PUBLIC,
      origin: 'own_thought',
      personId: null,
      runId: null,
      createdAt: NOW,
      updatedAt: NOW,
      lastTouchedAt: NOW,
    };
    const builtin: MindNode = { ...kept, id: 'B1', title: 'reflect', data: { builtin: 'reflect' } };
    const h = harness({
      reply: '{"today": "x"}',
      habits: {
        ran: () => undefined,
        rate: () => Promise.resolve(undefined),
        kept: () => [kept, builtin],
      },
    });
    await h.hb.job({
      kind: 'commitment',
      commitment: {
        id: 'C5',
        what: 'make posting the daily ideas in the hub a daily habit',
        audience: privateTo('discord:1'),
        person: { id: 'discord:1', name: 'Morgan' },
      },
    });
    const text = h.runs[0]?.instruction ?? '';
    expect(text).toContain('Habits you already keep: "Daily content picks" (every 24 h)');
    expect(text).toContain('commitment_fulfil with id C5');
    expect(text).toContain('never say it needs a public moment');
    expect(text).not.toContain('"reflect"');
    // Without such a habit: it waits for the owner to confirm in chat.
    const none = harness({ reply: '{"today": "x"}' });
    await none.hb.job({
      kind: 'commitment',
      commitment: { id: 'C6', what: 'x', audience: privateTo('discord:1') },
    });
    expect(none.runs[0]?.instruction).toContain('the owner confirming in chat');
  });

  it('passes the abort signal to the run', async () => {
    const h = harness({ reply: '{"today": "x"}' });
    const ac = new AbortController();
    await h.hb.job({ kind: 'outreach' }, ac.signal);
    expect(h.runs[0]?.signal).toBe(ac.signal);
  });
});
