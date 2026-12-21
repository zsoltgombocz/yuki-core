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
  ACTIVITIES,
  createHeartbeat,
  decideGate,
  gateStateSchema,
  seededRandom,
  type Activity,
  type BackgroundRun,
  type GateConfig,
  type HeartbeatLogEntry,
  type HeartbeatNotice,
  type HeartbeatDeps,
  heartbeatBalance,
  pickPromise,
  type Initiative,
  type OpenPromise,
  type OutreachPlan,
} from '../src/index.js';

const WEIGHTS: Record<Activity, number> = {
  reflect: 3,
  people_threads: 2,
  voice_check: 0.5,
  connect_two_notes: 1,
  my_day: 1,
  own_question: 1,
  creative: 1,
};
const CONFIG: GateConfig = {
  roam_probability: 0.45,
  roam_min_gap_hours: 2.5,
  enforce_roam_gap: false,
  inner_probability: 0.55,
  initiative_min_hours: 2,
  activity_weights: WEIGHTS,
};
const empty = () => gateStateSchema.parse({});

describe('heartbeat gate', () => {
  it('is deterministic for a seeded RNG and reused within the same hour', () => {
    const input = (seed: number) => ({
      state: empty(),
      hour: '2026-12-12T10',
      now: new Date('2026-12-12T09:13:00Z'),
      config: CONFIG,
      random: seededRandom(seed),
    });
    const a = decideGate(input(42));
    const b = decideGate(input(42));
    expect(a.decision).toEqual(b.decision);
    const again = decideGate({ ...input(7), state: a.state });
    expect(again.reused).toBe(true);
    expect(again.decision).toEqual(a.decision);
  });

  it('follows the weights and the least-recently-used rule over a simulated month', () => {
    const counts = Object.fromEntries(ACTIVITIES.map((a) => [a, 0])) as Record<Activity, number>;
    const pure = { ...counts };
    let state = empty();
    const random = seededRandom(1);
    let repeats = 0;
    let pureRepeats = 0;
    let last: Activity | undefined;
    let lastPure: Activity | undefined;
    const config = {
      ...CONFIG,
      roam_probability: 0,
      inner_probability: 1,
      activity_weights: { ...WEIGHTS, creative: 0 },
    };
    for (let day = 1; day <= 30; day++) {
      for (let h = 8; h <= 21; h++) {
        const now = new Date(Date.UTC(2026, 11, day, h - 1, 13));
        const r = decideGate({
          state,
          hour: `d${String(day)}h${String(h)}`,
          now,
          config,
          random,
        });
        state = r.state;
        const act = r.decision.activity;
        if (act === undefined) throw new Error('inner time must pick an activity');
        counts[act]++;
        if (act === last) repeats++;
        last = act;
        // The same weights without the LRU rule, for comparison.
        const p = decideGate({ state: empty(), hour: 'x', now, config, random });
        const pa = p.decision.activity;
        if (pa === undefined) throw new Error('inner time must pick an activity');
        pure[pa]++;
        if (pa === lastPure) pureRepeats++;
        lastPure = pa;
      }
    }
    expect(counts.creative).toBe(0);
    for (const a of ACTIVITIES.filter((x) => x !== 'creative'))
      expect(counts[a], a).toBeGreaterThan(0);
    expect(counts.reflect).toBeGreaterThan(counts.people_threads);
    expect(counts.people_threads).toBeGreaterThan(counts.voice_check);
    // LRU spreads the activities: fewer back-to-back repeats than weights alone.
    expect(repeats).toBeLessThan(pureRepeats);
  });

  it('an enforced roam gap forbids roaming', () => {
    const now = new Date('2026-12-12T09:13:00Z');
    const state = { ...empty(), lastRoamAt: '2026-12-12T08:13:00Z' };
    const r = decideGate({
      state,
      hour: 'h',
      now,
      config: {
        ...CONFIG,
        enforce_roam_gap: true,
        roam_probability: 1,
        inner_probability: 0,
      },
      random: seededRandom(3),
    });
    expect(r.decision.mode).toBe('rest');
  });

  it('rest is about (1 - roam) x (1 - inner) of the hours with the example config', () => {
    // Live day 2 saw 5 rests in 8 daytime hours; with 0.45 / 0.55 rest should be about a quarter.
    let state = empty();
    const random = seededRandom(11);
    const modes = { roam: 0, inner: 0, rest: 0 };
    for (let day = 1; day <= 60; day++) {
      for (let h = 8; h <= 21; h++) {
        const r = decideGate({
          state,
          hour: `d${String(day)}h${String(h)}`,
          now: new Date(Date.UTC(2026, 10, day, h - 1, 13)),
          config: CONFIG,
          random,
        });
        state = r.state;
        modes[r.decision.mode]++;
      }
    }
    const total = modes.roam + modes.inner + modes.rest;
    expect(modes.rest / total).toBeGreaterThan(0.2);
    expect(modes.rest / total).toBeLessThan(0.3);
    // With the roam gap enforced, rest grows only a little (hours after a roam can only be inner or rest).
    let gapState = empty();
    const gapModes = { roam: 0, inner: 0, rest: 0 };
    for (let day = 1; day <= 60; day++) {
      for (let h = 8; h <= 21; h++) {
        const r = decideGate({
          state: gapState,
          hour: `d${String(day)}h${String(h)}`,
          now: new Date(Date.UTC(2026, 10, day, h - 1, 13)),
          config: { ...CONFIG, enforce_roam_gap: true },
          random,
        });
        gapState = r.state;
        gapModes[r.decision.mode]++;
      }
    }
    expect(gapModes.rest / total).toBeLessThan(0.4);
  });
});

type RunCall = Parameters<BackgroundRun>[0];
const NOW = '2026-12-12T09:13:00Z';

function harness(opts: {
  reply?: string;
  toolCalls?: { name: string; ok: boolean }[];
  throws?: boolean;
  promises?: OpenPromise[];
  config?: Partial<GateConfig & { imbalance_warn_share: number }>;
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
  mind?: HeartbeatDeps['mind'];
  habits?: HeartbeatDeps['habits'];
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
      heartbeat: { ...CONFIG, imbalance_warn_share: 0.7, ...opts.config },
      promises: { heartbeat_gap_hours: 6, heartbeat_max_share: 0.34 },
    },
    jobs,
    people: () => opts.people ?? [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 5 }],
    openPromises: () => opts.promises ?? [],
    markPromiseHeartbeat: (id) => marked.push(id),
    ...(opts.mind ? { mind: opts.mind } : {}),
    ...(opts.habits ? { habits: opts.habits } : {}),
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
    random: seededRandom(5),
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
      counts: { promise: 0, roam: 1, inner: 0, rest: 5 },
      dominant: { kind: 'rest', percent: 83 },
    });
    expect(heartbeatBalance(log(['rest', 'rest', 'rest']), now, 0.7).dominant).toBeNull();
    expect(
      heartbeatBalance(log(['rest', 'rest', 'rest', 'roam', 'roam', 'inner']), now, 0.7).dominant,
    ).toBeNull();
  });
});

describe('heartbeat run', () => {
  it('always leaves a today line and an outreach decision with a reason', async () => {
    const h = harness({
      reply:
        'did stuff\n{"today": "read about comets, they are weirder than I thought", "shared": false, "reason": "nothing to share yet", "hint": null}',
      toolCalls: [
        { name: 'web_fetch', ok: true },
        { name: 'web_fetch', ok: true },
        { name: 'notes_write', ok: true },
      ],
    });
    await h.hb.run();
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

  it('never records an activity without a tool record: a run without tools gets a factual line only', async () => {
    const invented = harness({
      reply:
        '{"today": "went for a long walk and read three articles about Saturn", "shared": false, "reason": "quiet"}',
      toolCalls: [{ name: 'web_fetch', ok: false }],
    });
    await invented.hb.run();
    expect(invented.today).toHaveLength(1);
    expect(invented.today[0]?.text).toMatch(/hour: no tool used, nothing read or written$/);
    expect(invented.today[0]?.text).not.toContain('Saturn');

    const silent = harness({ reply: 'hmm' });
    await silent.hb.run();
    expect(silent.today).toHaveLength(1);
    const s2 = silent.jobs.get('heartbeat')?.state as { outreach: { reason: string }[] };
    expect(s2.outreach.at(-1)?.reason).toBe('no reason given');

    const pooled = harness({
      reply:
        '{"today": "kept the comet piece for Morgan", "pooled": true, "reason": "he likes space"}',
      toolCalls: [{ name: 'share_later', ok: true }],
    });
    await pooled.hb.run();
    expect(pooled.today[0]?.text).toBe('kept the comet piece for Morgan [share_later]');
    const state = pooled.jobs.get('heartbeat')?.state as {
      outreach: { decision: string; pooled: boolean }[];
    };
    expect(state.outreach.at(-1)).toMatchObject({ decision: 'none', pooled: true });
  });

  it('heartbeat runs never message anyone: send_message is not offered', async () => {
    const h = harness({ reply: '{"today": "t"}', config: { roam_probability: 1 } });
    await h.hb.run();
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
    await one.hb.run();
    expect(one.plans[0]).toEqual({
      kind: 'follow_up',
      thread: { id: 'T1', text: 'Morgan is going to play the new game tonight (2026-12-11).' },
    });
    // The thread text is private to Morgan and the run may be public: only a count is in the prompt.
    expect(one.runs[0]?.instruction).toContain('1 open thread you have not followed up');
    expect(one.runs[0]?.instruction).not.toContain('new game');
    // Two hours later the same choice: the thread was followed up, so code makes it a check-in.
    await one.clock.advanceAsync(2 * 3600_000);
    await one.hb.run();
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
    await h.hb.run();
    expect(h.plans[0]).toEqual({
      kind: 'share',
      share: { id: 'S1', item: 'a comet article', why: 'they like space' },
    });
    expect(h.usedShares).toEqual(['S1']);
    // The pool item is gone and the last outreach was a share: share is not offered, a choice of it becomes a check-in.
    await h.clock.advanceAsync(2 * 3600_000);
    await h.hb.run();
    expect(h.runs[1]?.instruction).toContain('You may choose: check_in, ask_opinion.');
    expect(h.plans[1]).toEqual({ kind: 'check_in' });
    expect(h.notices).toContainEqual(expect.objectContaining({ rule: 'share_rule' }));
  });

  it('a quiet heartbeat with no open threads after 8 hours of silence offers a check-in and sends one', async () => {
    const h = harness({
      config: { roam_probability: 0, inner_probability: 0 },
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 8 }],
      reply:
        'nothing to do\n{"today": "rested", "reason": "nothing found", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "we have not talked since the morning"}}',
    });
    expect(await h.hb.run()).toBe('rest');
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
    await long.hb.run();
    expect(long.runs[0]?.instruction).toContain('A friend would have said something by now');
    const short = harness({
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 3 }],
    });
    await short.hb.run();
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
    await live.hb.run();
    expect(live.runs[0]?.instruction).toContain(
      'No one this hour: Morgan (you are talking with them right now).',
    );
    expect(live.submitted).toEqual([]);
    expect(live.notices).toContainEqual(
      expect.objectContaining({ decision: 'rejected', rule: 'conversation_active', count: 0 }),
    );

    const quiet = harness({ reply: choice, quiet: true });
    await quiet.hb.run();
    expect(quiet.submitted).toEqual([]);
    expect(quiet.notices).toContainEqual(expect.objectContaining({ rule: 'quiet_hours' }));

    const recent = harness({
      reply: choice,
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 1 }],
    });
    await recent.hb.run();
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
    await busy.hb.run();
    expect(busy.submitted).toEqual([]);
    expect(busy.notices).toContainEqual(expect.objectContaining({ rule: 'busy' }));
    expect(busy.runs[0]?.instruction).toContain('until about');

    const unknown = harness({
      reply: '{"today": "t", "outreach": {"person": "Taylor", "kind": "check_in"}}',
    });
    await unknown.hb.run();
    expect(unknown.submitted).toEqual([]);
    expect(unknown.notices).toContainEqual(expect.objectContaining({ rule: 'unknown_person' }));

    const nobody = harness({ people: [] });
    await nobody.hb.run();
    expect(nobody.runs[0]?.instruction).toContain('There is no one you can write to first.');
  });

  it('the minimum gap counts from her last outreach', async () => {
    const h = harness({
      reply: '{"today": "t", "outreach": {"person": "Morgan", "kind": "ask_opinion"}}',
    });
    await h.hb.run();
    expect(h.plans).toEqual([{ kind: 'ask_opinion' }]);
    await h.clock.advanceAsync(30 * 60_000);
    // Same gate hour: the decision is reused, but the gap now blocks Morgan.
    await h.hb.run();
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
    await h.hb.run();
    expect(h.runs[0]?.instruction).not.toContain('your last message to them');
    expect(h.runs[0]?.instruction).toContain('If your last message to someone is still unanswered');
    await h.clock.advanceAsync(2 * 3_600_000);
    await h.hb.run();
    expect(h.runs[1]?.instruction).toContain(
      'your last message to them (check_in, about 2 h ago) is still unanswered',
    );
    expect(h.plans).toHaveLength(2);
    // Two unanswered in a row: no more outreach until they write.
    await h.clock.advanceAsync(2 * 3_600_000);
    await h.hb.run();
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
    await h.hb.run();
    expect(h.runs[3]?.instruction).toContain(
      'your last message to them (check_in, about 4 h ago) was answered',
    );
    expect(h.plans).toHaveLength(3);
  });

  it('an open promise takes priority over roaming, in its compartment', async () => {
    const h = harness({
      reply: '{"today": "read the lyrics", "shared": false, "reason": "done quietly"}',
      config: { roam_probability: 1 },
      promises: [
        {
          id: 'P1',
          content: 'read the Hollywood Undead lyrics',
          person: { id: 'discord:1', name: 'Morgan' },
        },
      ],
    });
    expect(await h.hb.run()).toBe('promise');
    // The id is named so promise_done can close it; notes are public, so a private run cannot write them.
    expect(h.runs[0]?.instruction).toContain(
      'Open promise first (id P1): "read the Hollywood Undead lyrics"',
    );
    expect(h.runs[0]?.instruction).toContain('promise_done and id P1');
    expect(h.runs[0]?.excludeTools).toEqual(['today_log', 'send_message', 'notes_write']);
    expect(h.runs[0]?.audience).toEqual(privateTo('discord:1'));
  });

  it('a promise waiting on someone, not due yet, or worked on within the gap leaves the hour to roaming', async () => {
    const at = (hoursAgo: number) => new Date(Date.parse(NOW) - hoursAgo * 3_600_000).toISOString();
    const morgan = { id: 'discord:1' as const, name: 'Morgan' };
    const cases: OpenPromise[] = [
      { id: 'W', content: 'wait for the decree', person: morgan, waitingOnOther: true },
      { id: 'D', content: 'later', person: morgan, dueAt: at(-3) },
      { id: 'G', content: 'recent', person: morgan, heartbeatAt: at(2) },
    ];
    for (const p of cases) {
      const h = harness({
        reply: '{"today": "t"}',
        config: { roam_probability: 1 },
        promises: [p],
      });
      expect(await h.hb.run()).toBe('roam');
      expect(h.marked).toEqual([]);
    }
    const ready = harness({
      reply: '{"today": "t"}',
      config: { roam_probability: 1 },
      promises: [
        cases[0]!,
        { id: 'R', content: 'due now', person: morgan, dueAt: at(1), heartbeatAt: at(7) },
      ],
    });
    expect(await ready.hb.run()).toBe('promise');
    expect(ready.marked).toEqual(['R']);
    expect(ready.runs[0]?.instruction).toContain('promise_update, id R, status waiting_on_other');
    // The roam the promise displaced does not start the roam gap.
    const state = gateStateSchema.parse(ready.jobs.get('heartbeat')?.state);
    expect(state.lastRoamAt).toBeNull();
  });

  it('promise heartbeats keep to about a third of the day, and a dominant kind is reported once a day', async () => {
    const h = harness({
      reply: '{"today": "t"}',
      config: { roam_probability: 1 },
      promises: [{ id: 'P', content: 'something', person: null }],
    });
    const at = (hoursAgo: number) => new Date(Date.parse(NOW) - hoursAgo * 3_600_000).toISOString();
    // Seven promise heartbeats in the last day (the loop before the cap).
    h.jobs.saveState('heartbeat', {
      kinds_log: [1, 2, 3, 4, 5, 6, 7].map((n) => ({
        at: at(n),
        kind: 'promise',
        group: 'promise',
      })),
    });
    expect(await h.hb.run()).toBe('roam');
    expect(h.notices).toContainEqual({
      type: 'heartbeat_imbalance',
      kind: 'promise',
      percent: 88,
      total: 8,
    });
    h.clock.advance(3_600_000);
    await h.hb.run();
    expect(h.notices.filter((n) => n.type === 'heartbeat_imbalance')).toHaveLength(1);
  });

  it('a research hour of the mind loop never gets the shell', async () => {
    const node = {
      id: 'C1',
      type: 'curiosity' as const,
      title: 'Tides',
      body: 'Tides',
      status: 'open',
      score: 0.9,
      data: {},
      visibility: PUBLIC,
      origin: 'reading' as const,
      personId: null,
      runId: null,
      createdAt: NOW,
      updatedAt: NOW,
      lastTouchedAt: NOW,
    };
    const after: string[] = [];
    const h = harness({
      reply: '{"today": "t"}',
      config: { roam_probability: 1 },
      mind: {
        chooseWork: () => ({
          kind: 'research',
          node,
          audience: PUBLIC,
          task: 'Research Tides.',
          json: '"research": {}',
          slot: 'S1',
        }),
        afterWork: (w) => after.push(w.kind),
        abandonWork: (w) => after.push(`abandoned ${w.slot}`),
      },
    });
    expect(await h.hb.run()).toBe('research');
    expect(h.runs[0]?.excludeTools).toEqual([
      'today_log',
      'send_message',
      'shell',
      'run_user_tool',
      'tools_reload',
    ]);
    expect(after).toEqual(['research']);
  });

  it('a roam hour whose web slot is taken reflects without web tools; a broken run gives the slot back', async () => {
    const taken = harness({
      reply: '{"today": "t"}',
      config: { roam_probability: 1 },
      mind: {
        chooseWork: () => undefined,
        afterWork: () => undefined,
        abandonWork: () => undefined,
      },
    });
    expect(await taken.hb.run()).toBe('reflect');
    expect(taken.runs[0]?.instruction).toContain('no web this hour');
    expect(taken.runs[0]?.excludeTools).toEqual(
      expect.arrayContaining(['web_search', 'web_fetch']),
    );
    const given: string[] = [];
    const broken = harness({
      throws: true,
      config: { roam_probability: 1 },
      mind: {
        chooseWork: () => ({
          kind: 'discovery',
          audience: PUBLIC,
          task: 'Roam.',
          json: '"curiosities": []',
          slot: 'S2',
        }),
        afterWork: () => undefined,
        abandonWork: (w) => given.push(w.slot),
      },
    });
    await expect(broken.hb.run()).rejects.toThrow('model down');
    expect(given).toEqual(['S2']);
  });

  it('her reason goes with the request labelled by the run taint; a failed run sends nothing', async () => {
    const priv = harness({
      reply:
        '{"today": "t", "outreach": {"person": "Morgan", "kind": "check_in", "reason": "about Taylor"}}',
      taint: privateTo('discord:2'),
    });
    await priv.hb.run();
    // The initiative drops a hint the recipient may not see (initiative.test.ts); the label travels with it.
    expect(priv.submitted[0]).toMatchObject({
      person: 'discord:1',
      hint: 'about Taylor',
      hintVisibility: privateTo('discord:2'),
    });
    const failing = harness({ throws: true });
    await expect(failing.hb.run()).rejects.toThrow('model down');
    expect(failing.submitted).toEqual([]);
    expect(failing.notices).toContainEqual(expect.objectContaining({ type: 'heartbeat' }));
  });
});

describe('inner time runs her habits', () => {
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

  it('a due habit of her own is the task, its run is recorded and rated from what she did only', async () => {
    const ran: string[] = [];
    const rated: { id: string; did: string }[] = [];
    const h = harness({
      config: { roam_probability: 0, inner_probability: 1 },
      reply: '{"today": "looked at Jupiter", "reason": "x", "outreach": {"kind": "none"}}',
      toolCalls: [{ name: 'web_search', ok: true }],
      people: [{ id: 'discord:1', name: 'Morgan', hoursSinceLastMessage: 5 }],
      habits: {
        pick: () => habit({ task: 'Look up tonight’s sky and note one thing.' }),
        ran: (id) => ran.push(id),
        rate: (id, _a, did) => {
          rated.push({ id, did });
          return Promise.resolve('enjoyed');
        },
      },
    });
    expect(await h.hb.run()).toBe('habit');
    expect(h.runs[0]?.instruction).toContain(
      'a habit of yours ("Sky watching"): Look up tonight’s sky',
    );
    expect(ran).toEqual(['H1']);
    expect(rated).toEqual([{ id: 'H1', did: 'looked at Jupiter (tools: web_search)' }]);
    expect(rated[0]?.did).not.toContain('Morgan');
  });

  it('a built-in habit keeps its old activity; with nothing due she reflects', async () => {
    const builtin = harness({
      config: { roam_probability: 0, inner_probability: 1 },
      reply: '{"today": "x"}',
      habits: {
        pick: () => habit({ builtin: 'connect_two_notes', task: '' }, 'connect two notes'),
        ran: () => undefined,
        rate: () => Promise.resolve(undefined),
      },
    });
    expect(await builtin.hb.run()).toBe('connect_two_notes');
    const none = harness({
      config: { roam_probability: 0, inner_probability: 1 },
      reply: '{"today": "x"}',
      habits: {
        pick: () => undefined,
        ran: () => undefined,
        rate: () => Promise.resolve(undefined),
      },
    });
    expect(await none.hb.run()).toBe('reflect');
  });
});

describe('jobs of the unified scheduler', () => {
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

  it('passes the abort signal to the run', async () => {
    const h = harness({ reply: '{"today": "x"}' });
    const ac = new AbortController();
    await h.hb.job({ kind: 'outreach' }, ac.signal);
    expect(h.runs[0]?.signal).toBe(ac.signal);
  });
});
