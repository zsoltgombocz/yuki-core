import {
  createFakeClock,
  createIdGenerator,
  createNullLogger,
  ok,
  type Config,
} from '@yuki/kernel';
import { canSee, privateTo, PUBLIC, type Audience, type MindNode } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  createCognitiveLoop,
  createMindStep,
  createTurnDigest,
  type ActExecutor,
  type LoopMind,
  type LoopNotice,
  type MindAction,
  type MindStep,
  type QueuedStimulus,
  type StepDecision,
  type StepContext,
  type StepRecorder,
} from '../src/index.js';
import { scriptedLlm } from './loop-llm.js';

const OWNER = 'discord:1000000000000000001';
const TAYLOR = 'discord:222222222222222222';
const START = '2026-12-11T13:00:00.000Z'; // 14:00 local

const loopConfig = (over: Partial<Config['loop']> = {}): Config['loop'] => ({
  enabled: true,
  wake_min_minutes: 10,
  wake_max_minutes: 90,
  idle_wake_minutes: 60,
  // Off unless a test turns it on (it adds a wake of its own).
  own_time_hours: 0,
  chain_depth_max: 3,
  queue_max: 200,
  turn_digest_after_minutes: 3,
  situation_default_hours: 2,
  situation_stale_hours: 24,
  stale_commitment_days: 7,
  deliver_full_max_chars: 500,
  working_set_k: 24,
  reject_backoff_minutes: 20,
  night_slowdown: true,
  steps_keep_days: 30,
  episodes: { public_keep_days: 14, private_keep_days: 0 },
  kinds: {},
  ...over,
});

/** A minimal in-memory mind behind the store's interface (tests only). */
function stubMind(clock: { now(): Date }) {
  const nodes: MindNode[] = [];
  const delivered: { ids: string[]; messageId: string }[] = [];
  const offeredLog: { ids: string[]; messageId: string }[] = [];
  const edges: { fromId: string; toId: string; kind: string }[] = [];
  let seq = 0;
  const node = (n: Partial<MindNode> & Pick<MindNode, 'type' | 'title' | 'status'>): MindNode => {
    const at = clock.now().toISOString();
    const full: MindNode = {
      id: n.id ?? `n${String(++seq)}`,
      body: '',
      score: null,
      data: {},
      visibility: PUBLIC,
      origin: 'conversation',
      personId: null,
      runId: null,
      createdAt: at,
      updatedAt: at,
      lastTouchedAt: at,
      ...n,
    };
    nodes.push(full);
    return full;
  };
  const visible = (a: Audience) => nodes.filter((n) => canSee(n.visibility, a));
  const mind: LoopMind = {
    get: (id, a) => visible(a).find((n) => n.id === id),
    workingSet: (_f, a) => ({
      items: visible(a).map((n) => ({ node: n, score: 1, why: [] })),
      leftOut: [],
      label: a,
    }),
    personNow: (p, a) => {
      const mine = visible(a).filter((n) => n.personId === p);
      return {
        commitments: mine.filter((n) => n.type === 'commitment'),
        deliverables: mine.filter((n) => n.type === 'deliverable'),
        situations: mine.filter((n) => n.type === 'situation'),
        asks: mine.filter((n) => n.type === 'ask'),
        facts: [],
        impression: null,
        edges: [],
        label: a,
      };
    },
    selfNow: (a) => ({
      focus: [],
      results: [],
      gaps: [],
      capabilities: [],
      introductions: [],
      label: a,
    }),
    markDelivered: (ids, messageId) => {
      delivered.push({ ids, messageId });
      for (const n of nodes)
        if (ids.includes(n.id)) {
          n.status = 'delivered';
          n.deliveredAt = clock.now().toISOString();
        }
      return ok(undefined);
    },
    commit: (input, taint) => {
      const label = taint.current();
      const n = node({
        type: 'commitment',
        title: input.what,
        status: 'open',
        personId: input.personId,
        visibility: label.ok ? label.value : privateTo(input.personId),
        ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
      });
      return ok({ id: n.id, merged: false });
    },
    transition: (id, to) => {
      const n = nodes.find((x) => x.id === id);
      if (!n) return { ok: false, error: { code: 'not_found', message: id } };
      n.status = to;
      return ok(n);
    },
    createNode: (input, taint) => {
      const label = taint.current();
      const n = node({
        type: input.type,
        title: input.title,
        status: input.status,
        personId: input.personId ?? null,
        visibility: label.ok ? label.value : PUBLIC,
        data: input.data ?? {},
        ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
      });
      return ok({ id: n.id });
    },
    setEndsAt: (id, endsAt) => {
      const n = nodes.find((x) => x.id === id);
      if (!n) return { ok: false, error: { code: 'not_found', message: id } };
      n.endsAt = endsAt;
      return ok(n);
    },
    answer: (askId, text) => {
      const n = nodes.find((x) => x.id === askId);
      if (n?.type !== 'ask') return { ok: false, error: { code: 'not_found', message: askId } };
      n.status = 'answered';
      n.data = { ...n.data, answer: text };
      // Promises waiting on it (data.blockedBy in this stub) open again.
      const resumed = nodes
        .filter(
          (c) => c.type === 'commitment' && c.status === 'waiting' && c.data.blockedBy === askId,
        )
        .map((c) => {
          c.status = 'open';
          return c.id;
        });
      return ok({ resumed });
    },
    link: (fromId, toId, kind) => {
      edges.push({ fromId, toId, kind });
      return { id: `e${String(edges.length)}` };
    },
    supersede: (newId, oldId) => {
      const old = nodes.find((x) => x.id === oldId);
      if (!old) return { ok: false, error: { code: 'not_found', message: oldId } };
      edges.push({ fromId: newId, toId: oldId, kind: 'supersedes' });
      old.status = 'closed';
      return ok(undefined);
    },
    expireSituations: (nowMs, { staleHours }) => {
      const out = { ended: [] as string[], closed: [] as string[] };
      for (const n of nodes) {
        if (n.type !== 'situation' || !['ongoing', 'upcoming', 'ended'].includes(n.status))
          continue;
        if (n.status === 'ended') continue;
        const end = n.endsAt ? Date.parse(n.endsAt) : NaN;
        if (Number.isFinite(end) && end <= nowMs) {
          n.status = 'ended';
          out.ended.push(n.id);
        } else if (
          !Number.isFinite(end) &&
          Date.parse(n.updatedAt) < nowMs - staleHours * 3_600_000
        ) {
          n.status = 'closed';
          out.closed.push(n.id);
        }
      }
      return out;
    },
    endAwaySituations: (personId, atMs) => {
      const closed: string[] = [];
      for (const n of nodes)
        if (
          n.type === 'situation' &&
          n.personId === personId &&
          n.status === 'ongoing' &&
          n.data.away === true &&
          Date.parse(n.createdAt) < atMs
        ) {
          n.status = 'closed';
          closed.push(n.id);
        }
      return closed;
    },
    markAsked: (askId, messageId) => {
      const n = nodes.find((x) => x.id === askId);
      if (n?.type !== 'ask') return { ok: false, error: { code: 'not_found', message: askId } };
      n.status = 'asked';
      n.data = { ...n.data, askedAt: clock.now().toISOString(), askedMessage: messageId };
      return ok(n);
    },
    markOffered: (ids, messageId) => {
      offeredLog.push({ ids, messageId });
      for (const n of nodes) if (ids.includes(n.id) && n.status === 'ready') n.status = 'offered';
      return ok(undefined);
    },
    ask: (input, taint) => {
      const existing = nodes.find(
        (n) => n.type === 'ask' && n.status === 'pending' && n.title === input.question,
      );
      if (existing) return ok({ id: existing.id, existing: true });
      const label = taint.current();
      const n = node({
        type: 'ask',
        title: input.question,
        status: 'pending',
        personId: input.personId,
        visibility: label.ok ? label.value : privateTo(input.personId),
        data: { why: input.why, ...(input.blocks !== undefined ? { blocks: input.blocks } : {}) },
      });
      const blocked = nodes.find((x) => x.id === input.blocks);
      if (blocked?.type === 'commitment' && ['open', 'in_progress'].includes(blocked.status)) {
        blocked.status = 'waiting';
        blocked.data = { ...blocked.data, blockedBy: n.id };
      }
      return ok({ id: n.id, existing: false });
    },
  };
  return { mind, nodes, node, delivered, edges, offered: offeredLog };
}

function setup(
  opts: {
    config?: Partial<Config['loop']>;
    storage?: Map<string, unknown>;
    script?: (s: QueuedStimulus, call: number) => Partial<StepDecision> | 'fail';
    quietUntil?: (nowMs: number) => number | undefined;
    executors?: Partial<Record<MindAction['kind'], ActExecutor>>;
    start?: string;
    mind?: ReturnType<typeof stubMind>;
    clock?: ReturnType<typeof createFakeClock>;
    digestReply?: string;
    material?: Parameters<typeof createTurnDigest>[0]['material'];
    quietMode?: () => boolean;
    conversationUntil?: (personId: string, nowMs: number) => number | undefined;
    initiative?: (nowMs: number) => { paused: boolean; quiet: boolean; untilMs: number | null };
    outreachAllowed?: (p: string) => boolean;
    onGiveUp?: (g: {
      key: string;
      kind: string;
      nodeId?: string;
      code: string;
      audience: Audience;
    }) => void;
  } = {},
) {
  const clock = opts.clock ?? createFakeClock(opts.start ?? START);
  const ids = createIdGenerator({ clock });
  const m = opts.mind ?? stubMind(clock);
  const storage = opts.storage ?? new Map<string, unknown>();
  const notices: LoopNotice[] = [];
  const recorded: Parameters<StepRecorder>[0][] = [];
  const seen: QueuedStimulus[] = [];
  const executed: MindAction[] = [];
  let calls = 0;
  const contexts: (StepContext | undefined)[] = [];
  const step: MindStep = (s, _now, _signal, context) => {
    seen.push(s);
    contexts.push(context);
    const out = opts.script?.(s, calls++) ?? { actions: [{ kind: 'rest' }] };
    if (out === 'fail')
      return Promise.resolve({ ok: false, error: { code: 'server', message: 'down' } });
    return Promise.resolve(ok({ actions: [], workingSet: [], leftOut: [], deadlines: [], ...out }));
  };
  const exec: ActExecutor = (a) => {
    executed.push(a);
    return Promise.resolve({ ok: true, code: 'queued', eventId: `ev${String(executed.length)}` });
  };
  const llm = scriptedLlm();
  if (opts.digestReply !== undefined) llm.enqueue(opts.digestReply);
  const loop = createCognitiveLoop({
    config: loopConfig(opts.config),
    ownerId: OWNER,
    mind: m.mind,
    step,
    digest: createTurnDigest({
      llm: llm.provider,
      mind: m.mind,
      clock,
      defaultHours: 2,
      material:
        opts.material ??
        ((_lane, _since) => ({
          text: 'Morgan: baking banana bread now, about an hour and a half',
          audience: privateTo(OWNER),
          personId: OWNER,
        })),
    }),
    storage: {
      get: (name) => (storage.has(name) ? { state: storage.get(name) } : undefined),
      saveState: (name, state) => storage.set(name, JSON.parse(JSON.stringify(state)) as unknown),
    },
    gates: {
      quietUntil: opts.quietUntil ?? (() => undefined),
      conversationUntil: opts.conversationUntil ?? (() => undefined),
      outreachAllowed: opts.outreachAllowed ?? (() => true),
      budgetStopped: () => false,
      ...(opts.quietMode ? { quietMode: opts.quietMode } : {}),
    },
    ...(opts.onGiveUp ? { onGiveUp: opts.onGiveUp } : {}),
    ...(opts.initiative ? { initiative: opts.initiative } : {}),
    recordStep: (st) => recorded.push(st),
    executors: opts.executors ?? {
      deliver: exec,
      reach_out: exec,
      ask_owner: exec,
      research: exec,
      habit: exec,
    },
    clock,
    ids,
    logger: createNullLogger(),
    notify: (n) => notices.push(n),
  });
  const steps = () => notices.filter((n) => n.type === 'mind_step');
  const queued = () => loop.status().queue;
  return {
    clock,
    loop,
    m,
    storage,
    notices,
    seen,
    executed,
    steps,
    queued,
    llm,
    recorded,
    contexts,
  };
}

const stim = (
  key: string,
  kind: QueuedStimulus['kind'],
  priority: QueuedStimulus['priority'],
  extra: Partial<QueuedStimulus> = {},
) => ({
  key,
  kind,
  priority,
  dueAt: START,
  audience: privateTo(OWNER),
  payload: {},
  ...extra,
});

describe('the stimulus queue', () => {
  it('coalesces by key: one step, the earliest due time and the highest priority win', async () => {
    const w = setup();
    w.loop.enqueue(
      stim('job:1', 'job_result', 3, { dueAt: '2026-12-11T13:10:00.000Z', payload: { a: 1 } }),
    );
    w.loop.enqueue(
      stim('job:1', 'job_result', 1, { dueAt: '2026-12-11T13:05:00.000Z', payload: { b: 2 } }),
    );
    expect(w.queued()).toHaveLength(1);
    expect(w.queued()[0]).toMatchObject({ priority: 1, count: 2, payload: { a: 1, b: 2 } });
    w.loop.start();
    await w.clock.advanceAsync(5 * 60_000);
    expect(w.seen.map((s) => s.key)).toEqual(['job:1']);
  });

  it('runs P0 before P2, then by due time', async () => {
    const w = setup();
    w.loop.enqueue(stim('late', 'wake', 3));
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.enqueue(stim('owner', 'owner', 0));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.seen.map((s) => s.key)).toEqual(['owner', 'job', 'late']);
  });

  it('survives a restart: what waited is loaded and runs when due', async () => {
    const storage = new Map<string, unknown>();
    const a = setup({ storage });
    a.loop.enqueue(stim('deadline:x', 'deadline', 1, { dueAt: '2026-12-11T15:00:00.000Z' }));
    a.loop.stop();
    const b = setup({ storage, start: '2026-12-11T14:00:00.000Z' });
    expect(b.queued().map((q) => q.key)).toContain('deadline:x');
    b.loop.start();
    await b.clock.advanceAsync(3600_000);
    expect(b.seen.map((s) => s.key)).toContain('deadline:x');
  });

  it('is event-pumped: nothing runs without a due stimulus, and an idle wake is kept', async () => {
    const w = setup();
    w.loop.start();
    expect(w.queued()).toMatchObject([
      { key: 'wake', kind: 'wake', dueAt: '2026-12-11T14:00:00.000Z' },
    ]);
    await w.clock.advanceAsync(59 * 60_000);
    expect(w.seen).toHaveLength(0);
    await w.clock.advanceAsync(60_000);
    expect(w.seen.map((s) => s.kind)).toEqual(['wake']);
  });
});

describe('actions and gates', () => {
  it('a rejected action comes back as a rejected_action stimulus with its reason', async () => {
    const w = setup({
      script: (_s, call) => (call === 0 ? { actions: [{ kind: 'research', nodeId: 'nope' }] } : {}),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    // Without a time it may run again, the rejection waits the backoff (20 min), not a moment.
    expect(w.seen.map((s) => s.kind)).toEqual(['wake']);
    expect(w.queued().find((q) => q.kind === 'rejected_action')?.dueAt).toBe(
      '2026-12-11T13:20:00.000Z',
    );
    await w.clock.advanceAsync(20 * 60_000);
    expect(w.seen.map((s) => s.kind)).toEqual(['wake', 'rejected_action']);
    expect(w.seen[1]).toMatchObject({
      depth: 1,
      payload: { reason: 'unknown_node', detail: 'nope', action: { kind: 'research' } },
    });
    expect(w.steps()[0]).toMatchObject({
      actions: [{ kind: 'research', outcome: 'rejected', code: 'unknown_node' }],
    });
    // The persistent step log gets the same, ids and codes only.
    expect(w.recorded[0]).toMatchObject({
      stimulus: { key: 'wake', kind: 'wake' },
      actions: [
        { action: { kind: 'research', nodeId: 'nope' }, accepted: false, reason: 'unknown_node' },
      ],
      visibility: privateTo(OWNER),
    });
    expect(w.loop.pending()[0]).toMatchObject({ kind: 'wake', summary: 'wake' });
  });

  it('nothing is dropped silently: invalid actions, missing executors, failed steps, the chain limit', async () => {
    const w = setup({
      executors: {},
      script: (s, call) =>
        call === 0
          ? { actions: [{ kind: 'fly_away' }, { kind: 'write', brief: 'a poem' }] }
          : s.kind === 'job_result'
            ? 'fail'
            : { actions: [{ kind: 'write', brief: 'again' }] },
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.steps()[0]).toMatchObject({
      actions: [
        { kind: 'fly_away', outcome: 'rejected', code: 'unknown_action' },
        { kind: 'write', outcome: 'rejected', code: 'no_executor' },
      ],
    });
    // The write keeps failing: the chain stops at depth 3 and says so (each link after the backoff).
    await w.clock.advanceAsync(100 * 60_000);
    expect(w.steps().some((s) => s.outcome === 'chain_stopped' && s.code === 'chain_limit')).toBe(
      true,
    );
    // A failed step is queued again, not lost.
    w.loop.enqueue(stim('job:9', 'job_result', 2));
    await w.clock.advanceAsync(0);
    expect(w.steps().at(-1)).toMatchObject({ outcome: 'step_failed', code: 'server' });
    expect(w.queued().find((q) => q.key === 'job:9')).toMatchObject({ payload: { failures: 1 } });
  });

  it('wake_at is clamped to 10–90 minutes and replaces the idle wake', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'wake_at', minutes: 600, why: 'later' }] } : {},
    });
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.steps()[0]).toMatchObject({
      actions: [{ kind: 'wake_at', outcome: 'accepted', code: 'wake_clamped' }],
    });
    expect(w.queued().filter((q) => q.kind === 'wake')).toMatchObject([
      { dueAt: '2026-12-11T14:00:00.000Z' }, // the idle wake at 60 min coalesced with the 90 min one
    ]);
    const v = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'wake_at', minutes: 1, why: 'soon' }] } : {},
    });
    v.loop.enqueue(stim('job', 'job_result', 2));
    v.loop.start();
    await v.clock.advanceAsync(0);
    expect(v.queued().find((q) => q.kind === 'wake')?.dueAt).toBe('2026-12-11T13:10:00.000Z');
  });

  it('quiet hours delay an outreach: rejected with the quiet-hours end, decided again then', async () => {
    const end = Date.parse('2026-12-11T14:30:00.000Z');
    const w = setup({
      // The gate itself, without the night slowdown (that holds the wake back; tested apart).
      config: { night_slowdown: false },
      quietUntil: (now) => (now < end ? end : undefined),
      script: (s) =>
        s.kind === 'wake' || s.kind === 'rejected_action'
          ? { actions: [{ kind: 'reach_out', personId: OWNER, reason: 'miss you' }] }
          : {},
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toHaveLength(0);
    expect(w.queued().find((q) => q.kind === 'rejected_action')).toMatchObject({
      dueAt: '2026-12-11T14:30:00.000Z',
      payload: { reason: 'quiet_hours' },
    });
    await w.clock.advanceAsync(90 * 60_000);
    expect(w.executed).toEqual([{ kind: 'reach_out', personId: OWNER, reason: 'miss you' }]);
  });

  it('the owner can mute a kind: a setting, not a code cap', async () => {
    const w = setup({
      config: { kinds: { research: { mode: 'muted', min_gap_minutes: 0 } } },
      script: (_s, call) => (call === 0 ? { actions: [{ kind: 'research', nodeId: 'c1' }] } : {}),
    });
    w.m.node({ id: 'c1', type: 'curiosity', title: 'comets', status: 'open' });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(20 * 60_000);
    expect(w.executed).toHaveLength(0);
    expect(w.seen[1]?.payload).toMatchObject({ reason: 'muted_by_owner' });
  });

  it('ask_owner: a pending ask goes, an ask already asked is not sent again', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0
          ? {
              actions: [
                { kind: 'ask_owner', askId: 'a1' },
                { kind: 'ask_owner', askId: 'a2' },
              ],
            }
          : {},
    });
    w.m.node({
      id: 'a1',
      type: 'ask',
      title: 'which camera?',
      status: 'pending',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'a2',
      type: 'ask',
      title: 'old',
      status: 'asked',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([{ kind: 'ask_owner', askId: 'a1' }]);
    expect(w.steps()[0]?.actions[1]).toMatchObject({ outcome: 'rejected', code: 'already_asked' });
    // Once the question went out it is marked asked: it is not sent again.
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'm1' });
    expect(w.m.nodes.find((n) => n.id === 'a1')?.status).toBe('asked');
  });
});

describe('backoff, quiet mode and the night', () => {
  it('a failed executor comes back after the backoff; a message that may never go is not retried', async () => {
    const w = setup({
      executors: {
        research: () => Promise.resolve({ ok: false, code: 'no_web_slot' }),
        reach_out: (a) => {
          w.executed.push(a);
          return Promise.resolve({ ok: true, code: 'requested', eventId: 'ev-r' });
        },
      },
      script: (s, call) =>
        call === 0
          ? {
              actions: [
                { kind: 'research', nodeId: 'c1' },
                { kind: 'reach_out', personId: OWNER, reason: 'hi' },
              ],
            }
          : s.kind === 'rejected_action'
            ? { actions: [{ kind: 'rest' }] }
            : {},
    });
    w.m.node({ id: 'c1', type: 'curiosity', title: 'comets', status: 'open' });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.queued().find((q) => q.key === 'rejected:research:c1')).toMatchObject({
      dueAt: '2026-12-11T13:20:00.000Z',
      payload: { reason: 'failed', detail: 'no_web_slot' },
    });
    // The orchestrator refuses the message for good (quiet mode at send): not re-queued, logged.
    w.loop.rejectedAtSend({ eventId: 'ev-r', rule: 'quiet_mode', retryAtMs: Infinity });
    expect(w.queued().some((q) => q.key.startsWith('rejected:reach_out'))).toBe(false);
    expect(w.notices).toContainEqual({
      type: 'mind_not_retried',
      kind: 'reach_out',
      reason: 'quiet_mode',
    });
    // A rejection at send without any time waits the backoff too.
    const v = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'reach_out', personId: OWNER, reason: 'hi' }] } : {},
    });
    v.loop.enqueue(stim('wake', 'wake', 3));
    v.loop.start();
    await v.clock.advanceAsync(0);
    v.loop.turnFinished({ eventIds: ['ev1'], status: 'held' });
    expect(v.queued().find((q) => q.kind === 'rejected_action')?.dueAt).toBe(
      '2026-12-11T13:20:00.000Z',
    );
  });

  it('quiet mode and a person who takes no messages: nothing is requested, nothing retried', async () => {
    const w = setup({
      quietMode: () => true,
      script: (_s, call) =>
        call === 0
          ? {
              actions: [
                { kind: 'reach_out', personId: OWNER, reason: 'hi' },
                { kind: 'reach_out', personId: TAYLOR, reason: 'hi' },
              ],
            }
          : {},
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toHaveLength(0);
    expect(w.steps()[0]?.actions.map((a) => a.code)).toEqual(['quiet_mode', 'quiet_mode']);
    expect(w.queued().filter((q) => q.kind === 'rejected_action')).toEqual([]);
    expect(w.notices.filter((n) => n.type === 'mind_not_retried')).toHaveLength(2);
    const v = setup({
      outreachAllowed: (p) => p !== TAYLOR,
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'reach_out', personId: TAYLOR, reason: 'hi' }] } : {},
    });
    // A public step may reach Taylor (a private one of the owner's may not, see visibility).
    v.loop.enqueue(stim('wake', 'wake', 3, { audience: PUBLIC }));
    v.loop.start();
    await v.clock.advanceAsync(0);
    expect(v.steps()[0]?.actions.map((a) => a.code)).toEqual(['outreach_disabled']);
    expect(v.queued().filter((q) => q.kind === 'rejected_action')).toEqual([]);
  });

  it('a reach-out from a compartment that may not reach the person is refused once, never retried', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'reach_out', personId: TAYLOR, reason: 'hi' }] } : {},
    });
    // The owner's private compartment may not write to Taylor.
    w.loop.enqueue(stim('wake', 'wake', 3, { audience: privateTo(OWNER) }));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toHaveLength(0);
    expect(w.steps()[0]?.actions.map((a) => a.code)).toEqual(['wrong_compartment']);
    expect(w.queued().filter((q) => q.kind === 'rejected_action')).toEqual([]);
    expect(w.notices.filter((n) => n.type === 'mind_not_retried')).toEqual([
      { type: 'mind_not_retried', kind: 'reach_out', reason: 'wrong_compartment' },
    ]);
    // Long after any backoff it has not come back.
    await w.clock.advanceAsync(3 * 60 * 60_000);
    expect(w.steps().flatMap((s) => s.actions.map((a) => a.code))).toEqual(['wrong_compartment']);
  });

  it('at night only urgent deadlines and the owner run; the rest and the idle wake wait for the morning', async () => {
    const end = Date.parse('2026-12-11T17:00:00.000Z');
    const w = setup({ quietUntil: (now) => (now < end ? end : undefined) });
    w.loop.enqueue(stim('job:1', 'job_result', 2));
    w.loop.enqueue(stim('deadline:c1', 'deadline', 1, { nodeId: 'c1' }));
    w.loop.enqueue(stim('owner', 'owner', 0));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.seen.map((s) => s.key)).toEqual(['owner', 'deadline:c1']);
    expect(w.queued().find((q) => q.key === 'job:1')?.dueAt).toBe('2026-12-11T17:00:00.000Z');
    // The idle wake is not every hour through the night: nothing wakes her before the morning.
    expect(
      w.queued().every((q) => Date.parse(q.dueAt) >= Date.parse('2026-12-11T17:00:00.000Z')),
    ).toBe(true);
    expect(w.loop.status().today).toMatchObject({ steps: 2, deferred: 1 });
    await w.clock.advanceAsync(4 * 3_600_000 - 1);
    expect(w.seen.map((s) => s.key)).toEqual(['owner', 'deadline:c1']);
    await w.clock.advanceAsync(1);
    expect(w.seen.map((s) => s.key)).toEqual(['owner', 'deadline:c1', 'job:1']);
  });

  it('a stimulus held back for the night is stored once, not in flight, and survives a restart as one', async () => {
    const end = Date.parse('2026-12-11T17:00:00.000Z');
    const storage = new Map<string, unknown>();
    const w = setup({ storage, quietUntil: (now) => (now < end ? end : undefined) });
    w.loop.enqueue(stim('job:1', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.seen).toEqual([]);
    const stored = (storage.get('mind_stimuli') as { key: string; takenAt?: string }[]).filter(
      (q) => q.key === 'job:1',
    );
    expect(stored).toHaveLength(1);
    expect(stored[0]?.takenAt).toBeUndefined();
    w.loop.stop();
    const b = setup({
      storage,
      start: '2026-12-11T13:30:00.000Z',
      quietUntil: (now) => (now < end ? end : undefined),
    });
    expect(b.queued().filter((q) => q.key === 'job:1')).toMatchObject([
      { dueAt: '2026-12-11T17:00:00.000Z' },
    ]);
  });

  it('counts the steps of the day (a new day starts at zero) and gives up loudly after the retries', async () => {
    const gaveUp: { key: string; kind: string; nodeId?: string; code: string }[] = [];
    const w = setup({
      script: (s) => (s.key === 'deadline:c1' ? 'fail' : {}),
      onGiveUp: (g) => gaveUp.push(g),
    });
    w.loop.enqueue(stim('deadline:c1', 'deadline', 1, { nodeId: 'c1' }));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.loop.status().today).toMatchObject({ day: '2026-12-11', steps: 1 });
    expect(w.steps()[0]).toMatchObject({ outcome: 'step_failed', stepsToday: 1 });
    await w.clock.advanceAsync(40 * 60_000);
    // Four tries (the first and three retries), then let go with a notice, never silently.
    expect(w.steps().filter((s) => s.stimulus.key === 'deadline:c1')).toHaveLength(4);
    expect(w.notices).toContainEqual({
      type: 'mind_gave_up',
      key: 'deadline:c1',
      kind: 'deadline',
      node: 'c1',
      code: 'server',
    });
    expect(gaveUp).toEqual([
      {
        key: 'deadline:c1',
        kind: 'deadline',
        nodeId: 'c1',
        code: 'server',
        audience: privateTo(OWNER),
      },
    ]);
    expect(w.queued().some((q) => q.key === 'deadline:c1')).toBe(false);
    await w.clock.advanceAsync(12 * 3_600_000);
    expect(w.loop.status().today.day).toBe('2026-12-12');
  });

  it('wake_at later than the wake already set: kept (and said so), or moved when she asks', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'wake_at', minutes: 80, why: 'later' }] } : {},
    });
    w.loop.start(); // the idle wake at 60 min
    w.loop.enqueue(stim('job', 'job_result', 2));
    await w.clock.advanceAsync(0);
    expect(w.steps()[0]?.actions[0]).toMatchObject({ code: 'wake_kept' });
    expect(w.queued().find((q) => q.kind === 'wake')?.dueAt).toBe('2026-12-11T14:00:00.000Z');
    const v = setup({
      script: (_s, call) =>
        call === 0
          ? { actions: [{ kind: 'wake_at', minutes: 80, why: 'later', replace: true }] }
          : {},
    });
    v.loop.start();
    v.loop.enqueue(stim('job', 'job_result', 2));
    await v.clock.advanceAsync(0);
    expect(v.steps()[0]?.actions[0]).toMatchObject({ code: 'wake_moved' });
    await v.clock.advanceAsync(60 * 60_000);
    // The sooner wake did not run: it waited for the time she asked for.
    expect(v.seen.map((s) => s.kind)).toEqual(['job_result']);
    await v.clock.advanceAsync(20 * 60_000);
    expect(v.seen.map((s) => s.kind)).toEqual(['job_result', 'wake']);
  });
});

describe('her own time', () => {
  it('after hours without anything of her own, a wake that is hers: work for others waits, a habit runs', async () => {
    const w = setup({
      config: { own_time_hours: 3 },
      script: (st) =>
        st.payload.why === 'own_time'
          ? {
              actions: [
                { kind: 'deliver', personId: OWNER, nodeIds: ['d1'] },
                { kind: 'habit', nodeId: 'h1' },
              ],
            }
          : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'the X list',
      body: '1. @alpha for news, 2. @beta for art, 3. @gamma for jokes',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'h1',
      type: 'habit',
      title: 'own question',
      status: 'active',
      visibility: PUBLIC,
    });
    w.loop.start();
    const own = w.queued().find((q) => q.key === 'own_time');
    expect(own?.dueAt).toBe(new Date(Date.parse(START) + 3 * 3_600_000).toISOString());
    await w.clock.advanceAsync(3 * 3_600_000);
    const step = w.steps().find((st) => st.stimulus.kind === 'wake' && st.actions.length === 2);
    expect(step?.actions).toEqual([
      expect.objectContaining({ kind: 'deliver', outcome: 'rejected', code: 'own_time' }),
      expect.objectContaining({ kind: 'habit', outcome: 'accepted' }),
    ]);
    expect(w.executed).toContainEqual({ kind: 'habit', nodeId: 'h1' });
    // The next one is three hours after what she just did.
    const next = w.queued().find((q) => q.key === 'own_time');
    expect(Date.parse(next?.dueAt ?? '')).toBeGreaterThanOrEqual(
      w.clock.nowMs() + 3 * 3_600_000 - 1000,
    );
  });

  it('is off at 0', () => {
    const w = setup({ config: { own_time_hours: 0 } });
    w.loop.start();
    expect(w.queued().some((q) => q.key === 'own_time')).toBe(false);
  });
});

describe('replays', () => {
  it('finished work goes to them while they are talking; a plain check-in waits', async () => {
    const w = setup({
      conversationUntil: () => Date.parse(START) + 10 * 60_000,
      script: (_s, call) =>
        call === 0
          ? {
              actions: [
                { kind: 'deliver', personId: OWNER, nodeIds: ['d1'] },
                { kind: 'reach_out', personId: OWNER, reason: 'check in' },
              ],
            }
          : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'the X list',
      body: '1. @alpha for news, 2. @beta for art, 3. @gamma for jokes',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([{ kind: 'deliver', personId: OWNER, nodeIds: ['d1'] }]);
    expect(w.steps()[0]?.actions[1]).toMatchObject({
      outcome: 'rejected',
      code: 'conversation_active',
    });
  });

  it('X list: finished, undelivered work for the owner makes the next reach-out a delivery carrying it', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'reach_out', personId: OWNER, reason: 'check in' }] } : {},
    });
    w.m.node({
      id: 'c1',
      type: 'commitment',
      title: 'find the X list',
      status: 'fulfilled',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'the X list',
      body: '1. @alpha for news, 2. @beta for art, 3. @gamma for jokes',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([{ kind: 'deliver', personId: OWNER, nodeIds: ['d1'] }]);
    expect(w.steps()[0]?.actions[0]).toMatchObject({
      outcome: 'accepted',
      code: 'deliver_preferred',
    });
    // On send the deliverable is marked delivered in the mind.
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'msg-7' });
    expect(w.m.delivered).toEqual([{ ids: ['d1'], messageId: 'msg-7' }]);
    expect(w.m.nodes.find((n) => n.id === 'd1')?.deliveredAt).toBeDefined();
  });

  it('banana bread: the digest writes a situation with its end; a reach-out waits for it, then a follow-up stimulus', async () => {
    const w = setup({
      digestReply: JSON.stringify({
        situations: [{ title: 'baking banana bread', ends_in_minutes: 90 }],
        commitments: [],
      }),
      script: (s) =>
        s.kind === 'turn_digest' || s.kind === 'deadline' || s.kind === 'rejected_action'
          ? { actions: [{ kind: 'reach_out', personId: OWNER, reason: 'how did it turn out?' }] }
          : {},
    });
    w.loop.start();
    w.loop.perceive({
      id: 'p1',
      source: 'discord_dm',
      lane: 'discord:dm:1',
      personId: OWNER,
      identity: 'platform',
      modality: 'text',
      latencyClass: 'conversational',
      final: true,
      text: 'baking banana bread now',
      refs: [],
      audience: privateTo(OWNER),
      at: START,
    });
    await w.clock.advanceAsync(3 * 60_000);
    const sit = w.m.nodes.find((n) => n.type === 'situation');
    expect(sit).toMatchObject({
      title: 'baking banana bread',
      status: 'ongoing',
      visibility: privateTo(OWNER),
      data: { estimated: false },
    });
    const ends = '2026-12-11T14:33:00.000Z';
    expect(sit?.endsAt).toBe(ends);
    // The digest stimulus ran: the reach-out was turned down until the bread is done.
    expect(w.executed).toHaveLength(0);
    expect(w.steps()[0]).toMatchObject({
      stimulus: { kind: 'turn_digest' },
      actions: [{ kind: 'reach_out', outcome: 'rejected', code: 'activity_running' }],
    });
    expect(w.queued().map((q) => [q.kind, q.dueAt])).toEqual(
      expect.arrayContaining([
        ['deadline', ends],
        ['rejected_action', ends],
      ]),
    );
    // Once it has ended (the situation is over), the follow-up goes.
    if (sit) sit.status = 'ended';
    await w.clock.advanceAsync(90 * 60_000);
    expect(w.executed[0]).toEqual({
      kind: 'reach_out',
      personId: OWNER,
      reason: 'how did it turn out?',
    });
  });

  it('a situation without a known end gets the default horizon, flagged estimated', async () => {
    const w = setup({
      digestReply: JSON.stringify({
        situations: [{ title: 'at the dentist', ends_in_minutes: null }],
        commitments: [{ what: 'send the recipe', due_in_minutes: 60 }],
      }),
    });
    w.loop.start();
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.m.nodes.find((n) => n.type === 'situation')).toMatchObject({
      endsAt: '2026-12-11T15:03:00.000Z',
      data: { estimated: true },
    });
    expect(w.m.nodes.find((n) => n.type === 'commitment')).toMatchObject({
      title: 'send the recipe',
      personId: OWNER,
      dueAt: '2026-12-11T14:03:00.000Z',
    });
  });
});

describe("the owner's pause and quiet", () => {
  it('a pause for 60 minutes holds her own steps (not the owner) and they run when it ends', async () => {
    const until = Date.parse('2026-12-11T14:00:00.000Z');
    const w = setup({
      initiative: (now) => ({ paused: now < until, quiet: false, untilMs: until }),
    });
    w.loop.enqueue(stim('job:1', 'job_result', 2));
    w.loop.enqueue(stim('deadline:c1', 'deadline', 1));
    w.loop.enqueue(stim('owner', 'owner', 0));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.seen.map((s) => s.key)).toEqual(['owner']);
    await w.clock.advanceAsync(59 * 60_000);
    expect(w.seen.map((s) => s.key)).toEqual(['owner']);
    await w.clock.advanceAsync(60_000);
    expect(w.seen.map((s) => s.key)).toEqual(['owner', 'deadline:c1', 'job:1']);
  });

  it('quiet: no message of her own is requested, other work goes on', async () => {
    const w = setup({
      initiative: () => ({ paused: false, quiet: true, untilMs: null }),
      script: (_s, call) =>
        call === 0
          ? {
              actions: [
                { kind: 'reach_out', personId: OWNER, reason: 'hi' },
                { kind: 'research', nodeId: 'c1' },
              ],
            }
          : {},
    });
    w.m.node({ id: 'c1', type: 'curiosity', title: 'comets', status: 'open' });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([{ kind: 'research', nodeId: 'c1' }]);
    expect(w.steps()[0]?.actions[0]).toMatchObject({ outcome: 'rejected', code: 'quiet_mode' });
  });
});

describe('background jobs report back', () => {
  it('every end of a tracked job is one job_result: done, an error, or lost in a restart', async () => {
    const storage = new Map<string, unknown>();
    const w = setup({ storage });
    w.loop.start();
    const done = w.loop.trackJob({
      key: 'web:c1',
      kind: 'research',
      audience: PUBLIC,
      nodeId: 'c1',
      depth: 1,
    });
    done('done');
    done('again'); // once only
    expect(w.queued().filter((q) => q.kind === 'job_result')).toMatchObject([
      { key: 'job:web:c1', depth: 2, nodeId: 'c1', payload: { job: 'research', outcome: 'done' } },
    ]);
    const drop = w.loop.trackJob({ key: 'habit:h1', kind: 'habit', audience: PUBLIC, depth: 0 });
    drop('dropped:expired', true);
    expect(w.queued().find((q) => q.key === 'job:habit:h1')?.payload).toEqual({
      job: 'habit',
      outcome: 'dropped:expired',
      error: true,
    });
    // A job running when the process stopped: the next start reports it as interrupted.
    w.loop.trackJob({
      key: 'commitment:c9',
      kind: 'commitment_step',
      audience: privateTo(OWNER),
      nodeId: 'c9',
      depth: 0,
    });
    w.loop.stop();
    const v = setup({ storage, start: '2026-12-11T13:30:00.000Z' });
    v.loop.start();
    expect(v.queued().find((q) => q.key === 'job:commitment:c9')).toMatchObject({
      audience: privateTo(OWNER),
      payload: { job: 'commitment_step', outcome: 'interrupted', error: true },
    });
  });

  it('an outgoing request whose fate never comes back is forgotten after a day', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'deliver', personId: OWNER, nodeIds: ['d1'] }] } : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'the list',
      body: 'milk, bread, tea',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toHaveLength(1);
    // A day later (steps ran meanwhile): a late fate for that event changes nothing.
    await w.clock.advanceAsync(25 * 3_600_000);
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'm1' });
    expect(w.m.delivered).toEqual([]);
  });
});

describe('the turn digest', () => {
  /** A lane's messages: id, time, text. The material starts after the id it is given. */
  const lane = (msgs: { id: string; ts: string; text: string }[]) => {
    const calls: { since: number; afterId: string | undefined }[] = [];
    const material: Parameters<typeof createTurnDigest>[0]['material'] = (
      _lane,
      since,
      _who,
      afterId,
    ) => {
      calls.push({ since, afterId });
      let rows = msgs.filter((m) => Date.parse(m.ts) >= since);
      const at = afterId === undefined ? -1 : rows.findIndex((m) => m.id === afterId);
      if (at >= 0) rows = rows.slice(at + 1);
      const last = rows.at(-1);
      if (!last) return undefined;
      return {
        text: rows.map((m) => m.text).join('\n'),
        audience: privateTo(OWNER),
        personId: OWNER,
        lastId: last.id,
        lastMs: Date.parse(last.ts),
      };
    };
    return { msgs, calls, material };
  };
  const reply = (situations: unknown[], commitments: unknown[] = []) =>
    JSON.stringify({ situations, commitments });
  const dm = { lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) };

  it('starts after the last message it read: a second pause digests only what is new, nothing new is no step', async () => {
    const l = lane([{ id: 'm1', ts: START, text: 'Morgan: baking bread, about 90 minutes' }]);
    const w = setup({ material: l.material });
    w.llm.enqueue(reply([{ title: 'baking bread', ends_in_minutes: 90 }]));
    w.loop.start();
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.llm.requests).toHaveLength(1);
    // A new message, then another pause: only m2 is read.
    l.msgs.push({ id: 'm2', ts: '2026-12-11T13:10:00.000Z', text: 'Morgan: exam tomorrow' });
    await w.clock.advanceAsync(7 * 60_000);
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    expect(l.calls.at(-1)).toMatchObject({ afterId: 'm1', since: Date.parse(START) });
    // The conversation read is only the new message (known situations are listed apart, as data).
    const conversation = /<data source=\\"conversation\\"[^]*?<\/data>/.exec(
      JSON.stringify(w.llm.lastRequest()),
    )?.[0];
    expect(conversation).toContain('exam tomorrow');
    expect(conversation).not.toContain('baking bread');
    // A pause with nothing new: no model call, no digest step.
    const digestSteps = w.seen.filter((s) => s.kind === 'turn_digest').length;
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.llm.requests).toHaveLength(2);
    expect(w.seen.filter((s) => s.kind === 'turn_digest')).toHaveLength(digestSteps);
  });

  it('times count from the last message, not from the digest; a situation said again supersedes the older one', async () => {
    // The last message was 20 minutes before the digest runs.
    const l = lane([
      { id: 'm1', ts: '2026-12-11T12:40:00.000Z', text: 'Morgan: baking banana bread, 90 minutes' },
    ]);
    const w = setup({ material: l.material });
    w.llm.enqueue(
      reply(
        [{ title: 'baking banana bread', ends_in_minutes: 90 }],
        [{ what: 'send the recipe', due_in_minutes: 60 }],
      ),
    );
    w.loop.start();
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    const sits = () => w.m.nodes.filter((n) => n.type === 'situation');
    expect(sits()).toHaveLength(1);
    expect(sits()[0]?.endsAt).toBe('2026-12-11T14:10:00.000Z');
    expect(w.m.nodes.find((n) => n.type === 'commitment')?.dueAt).toBe('2026-12-11T13:40:00.000Z');
    // Later the same thing is said with a new end: the one situation moves.
    l.msgs.push({
      id: 'm2',
      ts: '2026-12-11T13:30:00.000Z',
      text: 'Morgan: the banana bread needs 30 more minutes',
    });
    w.llm.enqueue(reply([{ title: 'Baking the banana bread', ends_in_minutes: 30 }]));
    await w.clock.advanceAsync(27 * 60_000);
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    // One live situation with the new end; the older one is closed and superseded by it.
    const live = sits().filter((n) => n.status === 'ongoing');
    expect(live).toHaveLength(1);
    expect(live[0]?.endsAt).toBe('2026-12-11T14:00:00.000Z');
    const older = sits().find((n) => n.status !== 'ongoing');
    expect(older?.status).toBe('closed');
    expect(w.m.edges).toContainEqual({
      fromId: live[0]?.id,
      toId: older?.id,
      kind: 'supersedes',
    });
  });

  it('a failed digest is tried again once later; a spent budget up to three times', async () => {
    const l = lane([{ id: 'm1', ts: START, text: 'Morgan: at the dentist' }]);
    const w = setup({ material: l.material });
    w.llm.enqueue({ error: 'server' });
    w.llm.enqueue({ error: 'server' });
    w.loop.start();
    w.loop.noteActivity(dm);
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.notices.filter((n) => n.type === 'mind_digest')).toMatchObject([
      { code: 'server', retry: true },
    ]);
    await w.clock.advanceAsync(10 * 60_000);
    expect(w.llm.requests).toHaveLength(2);
    expect(w.notices.filter((n) => n.type === 'mind_digest').at(-1)).toMatchObject({
      code: 'server',
      retry: false,
    });
    await w.clock.advanceAsync(60 * 60_000);
    expect(w.llm.requests).toHaveLength(2);
    const v = setup({ material: l.material });
    for (let i = 0; i < 3; i++) v.llm.enqueue({ error: 'budget_exceeded' });
    v.llm.enqueue(reply([{ title: 'at the dentist', ends_in_minutes: 60 }]));
    v.loop.start();
    v.loop.noteActivity(dm);
    await v.clock.advanceAsync(3 * 60_000 + 3 * 60 * 60_000);
    expect(v.llm.requests).toHaveLength(4);
    expect(v.m.nodes.filter((n) => n.type === 'situation')).toHaveLength(1);
  });
});

describe('commitments start early', () => {
  it('a promise from the digest gets a stimulus of its own at once; a done one is not worked on again', async () => {
    const w = setup({
      digestReply: JSON.stringify({
        situations: [],
        commitments: [{ what: 'a list of ten sci-fi books', due_in_minutes: 1440 }],
      }),
      script: (s) =>
        s.key.startsWith('attend:') && s.nodeId !== undefined
          ? { actions: [{ kind: 'commitment_step', nodeId: s.nodeId }] }
          : {},
      executors: {
        commitment_step: (a) => {
          executedSteps.push(a);
          return Promise.resolve({ ok: true, code: 'queued' });
        },
      },
    });
    const executedSteps: MindAction[] = [];
    w.loop.start();
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    const c = w.m.nodes.find((n) => n.type === 'commitment');
    expect(c).toMatchObject({ status: 'open', dueAt: '2026-12-12T13:03:00.000Z' });
    // Not at its due time tomorrow: now, in the promise's own compartment.
    expect(w.seen.find((s) => s.key === `attend:${c?.id ?? ''}`)).toMatchObject({
      kind: 'deadline',
      priority: 1,
      audience: privateTo(OWNER),
      payload: { why: 'new_commitment' },
    });
    expect(executedSteps).toEqual([{ kind: 'commitment_step', nodeId: c?.id }]);
    // Done: a step on it is turned down.
    if (c) c.status = 'fulfilled';
    w.loop.attend({ nodeId: c?.id ?? '', why: 'resumed', audience: privateTo(OWNER) });
    await w.clock.advanceAsync(0);
    expect(executedSteps).toHaveLength(1);
    expect(
      w.steps().filter((x) => x.stimulus.key === `attend:${c?.id ?? ''}`)[1]?.actions[0],
    ).toMatchObject({ outcome: 'rejected', code: 'not_open' });
  });

  it("the owner's answer in a conversation answers her waiting question and the promise it blocked starts again", async () => {
    const w = setup({
      digestReply: JSON.stringify({
        situations: [],
        commitments: [],
        answers: [
          { id: 'a1', answer: 'orange' },
          { id: 'made-up', answer: 'x' },
        ],
      }),
    });
    w.m.node({
      id: 'c1',
      type: 'commitment',
      title: 'draw the fox',
      status: 'waiting',
      personId: OWNER,
      visibility: privateTo(OWNER),
      data: { blockedBy: 'a1' },
    });
    w.m.node({
      id: 'a1',
      type: 'ask',
      title: 'which colour should the fox be?',
      status: 'asked',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.start();
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.m.nodes.find((n) => n.id === 'a1')).toMatchObject({
      status: 'answered',
      data: { answer: 'orange' },
    });
    expect(w.m.nodes.find((n) => n.id === 'c1')?.status).toBe('open');
    // The digest saw the question; the resumed promise got its stimulus.
    const prompt = JSON.stringify(w.llm.lastRequest());
    expect(prompt).toContain('which colour should the fox be?');
    expect(w.seen.map((s) => s.key)).toContain('attend:c1');
    expect(w.seen.find((s) => s.kind === 'turn_digest')?.payload).toMatchObject({
      answered: ['a1'],
    });
  });
});

describe('visibility', () => {
  it('a private deliverable is never acted on in a public compartment, nor handed to someone else', async () => {
    const w = setup({
      script: (s, call) =>
        call === 0
          ? { actions: [{ kind: 'deliver', personId: OWNER, nodeIds: ['d1'] }] }
          : call === 1
            ? { actions: [{ kind: 'deliver', personId: TAYLOR, nodeIds: ['d1'] }] }
            : s.kind === 'rejected_action'
              ? { actions: [{ kind: 'rest' }] }
              : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'private finding',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake:public', 'wake', 3, { audience: PUBLIC }));
    w.loop.enqueue(stim('wake:owner', 'wake', 3, { dueAt: '2026-12-11T13:01:00.000Z' }));
    w.loop.start();
    await w.clock.advanceAsync(30 * 60_000);
    expect(w.executed).toHaveLength(0);
    const codes = w.steps().flatMap((s) => s.actions.map((a) => a.code));
    expect(codes.slice(0, 1)).toEqual(['unknown_node']);
    expect(codes).toContain('unknown_node');
    // The rejection stays in the public compartment and names no content.
    const rej = w.seen.find((s) => s.kind === 'rejected_action' && s.audience.kind === 'public');
    expect(JSON.stringify(rej?.payload)).not.toContain('private finding');
  });

  it('the step reads the working set through the stimulus compartment only', async () => {
    const clock = createFakeClock(START);
    const m = stubMind(clock);
    m.node({ id: 'pub', type: 'curiosity', title: 'comets', status: 'open' });
    m.node({
      id: 'priv',
      type: 'deliverable',
      title: 'secret list',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    const llm = scriptedLlm();
    llm.enqueue(JSON.stringify({ thought: 'hm', actions: [{ kind: 'rest' }] }));
    const step = createMindStep({
      llm: llm.provider,
      mind: m.mind,
      k: 10,
      timezone: 'Europe/Budapest',
      nameOf: (id) => id,
    });
    const r = await step(
      {
        ...stim('w', 'wake', 3, { audience: PUBLIC }),
        id: 's1',
        count: 1,
        depth: 0,
        enqueuedAt: START,
      },
      clock.nowMs(),
    );
    expect(r.ok && r.value.workingSet.map((x) => x.id)).toEqual(['pub']);
    const sent = JSON.stringify(llm.lastRequest());
    expect(sent).toContain('comets');
    expect(sent).not.toContain('secret list');
  });
});

describe('the mind keeps its own house', () => {
  const ownerSays = (text: string, at: string) => ({
    id: `p-${at}`,
    source: 'discord_dm',
    lane: 'discord:dm:1',
    personId: OWNER,
    identity: 'platform' as const,
    modality: 'text' as const,
    latencyClass: 'conversational' as const,
    final: true,
    text,
    refs: [],
    audience: privateTo(OWNER),
    at,
  });

  it('an ask whose message was refused at send stays pending and is never answered by a later, unrelated message', async () => {
    // Created 08:40:21; the outreach was refused by the minimum gap; at 10:45 the owner
    // writes about something else, and the digest model claims the question was answered.
    const clock = createFakeClock('2026-12-28T07:40:21.000Z');
    const m = stubMind(clock);
    m.node({
      id: 'bond',
      type: 'ask',
      title: 'the full report on the escape game?',
      status: 'pending',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    const w = setup({
      clock,
      mind: m,
      script: (s, call) =>
        call === 0 ? { actions: [{ kind: 'ask_owner', askId: 'bond' }] } : { actions: [] },
      material: () => ({
        text: '[10:45] Morgan: morning! the new outfit files are up',
        audience: privateTo(OWNER),
        personId: OWNER,
        lastId: 'm-1045',
        lastMs: Date.parse('2026-12-28T09:45:00.000Z'),
        lastPersonMs: Date.parse('2026-12-28T09:45:00.000Z'),
      }),
    });
    w.loop.enqueue(stim('attend:bond', 'deadline', 1, { dueAt: '2026-12-28T07:40:21.000Z' }));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([{ kind: 'ask_owner', askId: 'bond' }]);
    w.loop.rejectedAtSend({
      eventId: 'ev1',
      rule: 'min_gap',
      retryAtMs: Date.parse('2026-12-28T08:40:21.000Z'),
    });
    expect(m.nodes.find((n) => n.id === 'bond')?.status).toBe('pending');
    await w.clock.advanceAsync(Date.parse('2026-12-28T09:45:00.000Z') - w.clock.nowMs());
    w.llm.enqueue(
      JSON.stringify({ situations: [], commitments: [], answers: [{ id: 'bond', answer: 'in' }] }),
    );
    w.loop.perceive(ownerSays('morning! the new outfit files are up', '2026-12-28T09:45:00.000Z'));
    await w.clock.advanceAsync(3 * 60_000);
    // Never offered to the digest, never answered: the promise it blocks does not move.
    expect(m.nodes.find((n) => n.id === 'bond')?.status).toBe('pending');
    const prompt = JSON.stringify(w.llm.lastRequest());
    expect(prompt).not.toContain('the full report on the escape game');
    expect(w.seen.find((s) => s.kind === 'turn_digest')?.payload.answered).toBeUndefined();
  });

  it('an ask counts as asked only once its message went out, and only a later message answers it', async () => {
    const w = setup({
      script: (_s, call) => (call === 0 ? { actions: [{ kind: 'ask_owner', askId: 'a1' }] } : {}),
      material: () => ({
        text: 'Morgan: it was blue, by the way',
        audience: privateTo(OWNER),
        personId: OWNER,
        lastId: 'm2',
        lastMs: Date.parse('2026-12-11T13:01:00.000Z'),
        lastPersonMs: Date.parse('2026-12-11T13:01:00.000Z'),
      }),
    });
    w.m.node({
      id: 'a1',
      type: 'ask',
      title: 'which colour was the car?',
      status: 'pending',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(30_000);
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'm1' });
    expect(w.m.nodes.find((n) => n.id === 'a1')).toMatchObject({
      status: 'asked',
      data: { askedAt: '2026-12-11T13:00:30.000Z', askedMessage: 'm1' },
    });
    w.llm.enqueue(
      JSON.stringify({ situations: [], commitments: [], answers: [{ id: 'a1', answer: 'blue' }] }),
    );
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.m.nodes.find((n) => n.id === 'a1')).toMatchObject({
      status: 'answered',
      data: { answer: 'blue' },
    });
    // The question was shown with the time it went out.
    expect(JSON.stringify(w.llm.lastRequest())).toContain(
      'which colour was the car? (asked 13:00)',
    );
  });

  it('a message older than the question does not answer it', async () => {
    const w = setup({
      material: () => ({
        text: 'Morgan: blue',
        audience: privateTo(OWNER),
        personId: OWNER,
        lastId: 'm0',
        lastMs: Date.parse('2026-12-11T12:30:00.000Z'),
        lastPersonMs: Date.parse('2026-12-11T12:30:00.000Z'),
      }),
    });
    w.m.node({
      id: 'a1',
      type: 'ask',
      title: 'which colour?',
      status: 'asked',
      personId: OWNER,
      visibility: privateTo(OWNER),
      data: { askedAt: '2026-12-11T12:45:00.000Z' },
    });
    w.llm.enqueue(
      JSON.stringify({ situations: [], commitments: [], answers: [{ id: 'a1', answer: 'blue' }] }),
    );
    w.loop.start();
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    expect(w.m.nodes.find((n) => n.id === 'a1')?.status).toBe('asked');
  });

  it('long work is only offered: marked offered on send, never offered or delivered again by the loop', async () => {
    const executed: MindAction[] = [];
    const w = setup({
      executors: {
        deliver: (a) => {
          executed.push(a);
          return Promise.resolve({ ok: true, code: 'offered', eventId: 'ev-d', offer: true });
        },
        reach_out: (a) => {
          executed.push(a);
          return Promise.resolve({ ok: true, code: 'requested', eventId: 'ev-r' });
        },
      },
      script: (_s, call) =>
        call === 0
          ? { actions: [{ kind: 'deliver', personId: OWNER, nodeIds: ['d1'] }] }
          : call === 1
            ? {
                actions: [
                  { kind: 'deliver', personId: OWNER, nodeIds: ['d1'] },
                  { kind: 'reach_out', personId: OWNER, reason: 'hi' },
                ],
              }
            : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'the decree',
      body: 'By decree: ten minutes of speaking only in a royal voice.',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    w.loop.turnFinished({ eventIds: ['ev-d'], status: 'replied', messageId: 'm-offer' });
    expect(w.m.offered).toEqual([{ ids: ['d1'], messageId: 'm-offer' }]);
    expect(w.m.delivered).toEqual([]);
    expect(w.m.nodes.find((n) => n.id === 'd1')?.status).toBe('offered');
    // The owner answers (so the brake is off); the step after their message wants to deliver again.
    w.loop.perceive(ownerSays('ok', '2026-12-11T13:00:00.000Z'));
    await w.clock.advanceAsync(3 * 60_000);
    const last = w.steps().find((st) => st.stimulus.kind === 'turn_digest');
    expect(last?.actions[0]).toMatchObject({ kind: 'deliver', code: 'already_offered' });
    // A plain reach-out is not turned into a delivery of work already offered.
    expect(last?.actions[1]).toMatchObject({ kind: 'reach_out', outcome: 'accepted' });
    expect(executed.at(-1)).toEqual({ kind: 'reach_out', personId: OWNER, reason: 'hi' });
  });

  it('work that says the same as work already handed over is not handed over again', async () => {
    const w = setup({
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'deliver', personId: OWNER, nodeIds: ['d2'] }] } : {},
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'X username ideas for Morgan',
      status: 'delivered',
      deliveredAt: START,
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'd2',
      type: 'deliverable',
      title: 'username ideas for X for Morgan',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toEqual([]);
    expect(w.steps()[0]?.actions[0]).toMatchObject({ code: 'already_delivered' });
  });

  it('a stale promise reopened by hand is not worked on silently: it goes to the owner as a question', async () => {
    const executed: MindAction[] = [];
    const w = setup({
      executors: {
        commitment_step: (a) => {
          executed.push(a);
          return Promise.resolve({ ok: true, code: 'queued' });
        },
      },
      script: (s) =>
        s.kind === 'wake' ? { actions: [{ kind: 'commitment_step', nodeId: 'old' }] } : {},
    });
    w.m.node({
      id: 'old',
      type: 'commitment',
      title: 'make the first decree something ridiculous',
      status: 'open',
      personId: OWNER,
      visibility: privateTo(OWNER),
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    w.m.node({
      id: 'fresh',
      type: 'commitment',
      title: 'an old promise said again yesterday',
      status: 'open',
      personId: OWNER,
      visibility: privateTo(OWNER),
      createdAt: '2026-12-01T10:00:00.000Z',
      data: { confirmedAt: '2026-12-10T10:00:00.000Z' },
    });
    w.loop.enqueue(stim('wake', 'wake', 3));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(executed).toEqual([]);
    expect(w.steps()[0]?.actions[0]).toMatchObject({ code: 'stale_commitment' });
    const ask = w.m.nodes.find((n) => n.type === 'ask');
    expect(ask).toMatchObject({
      status: 'pending',
      personId: OWNER,
      visibility: privateTo(OWNER),
      data: { blocks: 'old' },
    });
    expect(ask?.title).toContain('make the first decree something ridiculous');
    expect(ask?.title).toContain('2026-12-01');
    expect(w.m.nodes.find((n) => n.id === 'old')?.status).toBe('waiting');
    // The question gets a step of its own; the refusal itself is not queued again.
    expect(w.seen.map((s) => s.key)).toContain(`attend:${ask?.id ?? ''}`);
    expect(w.queued().some((q) => q.key.startsWith('rejected:commitment_step'))).toBe(false);
    // A promise confirmed lately is worked on.
    const v = setup({
      executors: {
        commitment_step: (a) => {
          executed.push(a);
          return Promise.resolve({ ok: true, code: 'queued' });
        },
      },
      script: (_s, call) =>
        call === 0 ? { actions: [{ kind: 'commitment_step', nodeId: 'fresh' }] } : {},
      mind: w.m,
    });
    v.loop.enqueue(stim('wake', 'wake', 3));
    v.loop.start();
    await v.clock.advanceAsync(0);
    expect(executed).toEqual([{ kind: 'commitment_step', nodeId: 'fresh' }]);
  });

  it('the outreach brake: one unanswered message stands while they sleep; never twice about the same thing', async () => {
    const w = setup({
      script: (s, call) =>
        call === 0
          ? {
              actions: [{ kind: 'reach_out', personId: OWNER, reason: 'X handle?', about: ['h1'] }],
            }
          : s.kind === 'wake'
            ? {
                actions: [
                  { kind: 'reach_out', personId: OWNER, reason: 'X handle again', about: ['h1'] },
                  { kind: 'reach_out', personId: OWNER, reason: 'something new' },
                ],
              }
            : {},
    });
    w.m.node({
      id: 'h1',
      type: 'curiosity',
      title: 'her X handle',
      status: 'open',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'sleep',
      type: 'situation',
      title: 'Morgan went to sleep',
      status: 'ongoing',
      personId: OWNER,
      visibility: privateTo(OWNER),
      data: { away: true },
    });
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.executed).toHaveLength(1);
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'm1' });
    // Asleep (and nothing heard since the situation began): nothing new on top, never the same again.
    w.loop.enqueue(stim('wake', 'wake', 3, { dueAt: '2026-12-11T13:30:00.000Z' }));
    await w.clock.advanceAsync(30 * 60_000);
    expect(
      w
        .steps()
        .at(-1)
        ?.actions.map((a) => a.code),
    ).toEqual(['already_unanswered', 'away_unanswered']);
    expect(w.executed).toHaveLength(1);
    expect(w.queued().filter((q) => q.kind === 'rejected_action')).toEqual([]);
    // The next step is told what is still unanswered.
    expect(w.contexts.at(-1)?.unanswered).toEqual([
      {
        personId: OWNER,
        kind: 'reach_out',
        ids: ['h1'],
        atMs: Date.parse('2026-12-11T13:00:00.000Z'),
      },
    ]);
    // They write: the sleep is over, nothing stands unanswered, a new message may go.
    w.loop.perceive(ownerSays('morning', '2026-12-11T14:00:00.000Z'));
    expect(w.m.nodes.find((n) => n.id === 'sleep')?.status).toBe('closed');
    w.loop.enqueue(stim('wake', 'wake', 3, { dueAt: '2026-12-11T14:10:00.000Z' }));
    await w.clock.advanceAsync(40 * 60_000);
    expect(w.executed).toHaveLength(3);
  });

  it('an unanswered message about one thing blocks another about it even when they are awake', async () => {
    const w = setup({
      script: (s) =>
        s.kind === 'wake' || s.kind === 'job_result'
          ? { actions: [{ kind: 'ask_owner', askId: 'a1' }] }
          : {},
    });
    w.m.node({
      id: 'a1',
      type: 'ask',
      title: 'which handle?',
      status: 'pending',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    // Sent, but (say) the ask was put back to pending meanwhile: the brake still knows the id.
    w.loop.turnFinished({ eventIds: ['ev1'], status: 'replied', messageId: 'm1' });
    const a = w.m.nodes.find((n) => n.id === 'a1');
    if (a) a.status = 'pending';
    w.loop.enqueue(stim('wake', 'wake', 3, { dueAt: '2026-12-11T13:20:00.000Z' }));
    await w.clock.advanceAsync(20 * 60_000);
    expect(w.steps().at(-1)?.actions[0]).toMatchObject({ code: 'already_unanswered' });
  });

  it('a refusal that cannot change reaches the next steps, and the same action again is refused at once', async () => {
    const w = setup({
      script: (s) =>
        s.kind === 'wake' || s.kind === 'job_result'
          ? { actions: [{ kind: 'content_step', nodeId: 's1' }] }
          : { actions: [{ kind: 'rest' }] },
    });
    w.m.node({
      id: 's1',
      type: 'situation',
      title: 'Morgan is at work',
      status: 'ongoing',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.steps()[0]?.actions[0]).toMatchObject({ code: 'wrong_type' });
    w.loop.enqueue(stim('wake', 'wake', 3, { dueAt: '2026-12-11T13:05:00.000Z' }));
    await w.clock.advanceAsync(5 * 60_000);
    const wake = w.seen.findIndex((s) => s.key === 'wake');
    expect(w.contexts[wake]?.refusals).toEqual([
      {
        kind: 'content_step',
        target: ['s1'],
        code: 'wrong_type',
        atMs: Date.parse('2026-12-11T13:00:00.000Z'),
      },
    ]);
    const again = w.steps().find((st) => st.stimulus.key === 'wake');
    expect(again?.actions[0]).toMatchObject({ kind: 'content_step', code: 'repeated_refusal' });
    // Not queued back (no backoff spam), only logged.
    expect(w.queued().filter((q) => q.key === 'rejected:content_step:s1')).toHaveLength(1);
    expect(w.notices).toContainEqual({
      type: 'mind_not_retried',
      kind: 'content_step',
      reason: 'repeated_refusal',
    });
    // Refusals from another compartment are never shown.
    const pub = setup({ script: () => ({ actions: [{ kind: 'rest' }] }), mind: w.m });
    pub.loop.enqueue(stim('wake', 'wake', 3, { audience: PUBLIC }));
    pub.loop.start();
    await pub.clock.advanceAsync(0);
    expect(pub.contexts[0]?.refusals).toBeUndefined();
  });

  it('situations whose time is over end before a step', async () => {
    const w = setup();
    w.m.node({
      id: 's1',
      type: 'situation',
      title: 'at the dentist',
      status: 'ongoing',
      personId: OWNER,
      visibility: privateTo(OWNER),
      endsAt: '2026-12-11T12:00:00.000Z',
    });
    w.loop.enqueue(stim('job', 'job_result', 2));
    w.loop.start();
    await w.clock.advanceAsync(0);
    expect(w.m.nodes.find((n) => n.id === 's1')?.status).toBe('ended');
    expect(w.notices).toContainEqual({ type: 'mind_situations_expired', ended: 1, closed: 0 });
  });

  it('the digest links a situation to the promise it is about, flags away, and marks work given in the conversation', async () => {
    const w = setup({
      material: () => ({
        text: [
          'Yuki: here they are: moonlit.fox, quiet.comet, velvet.thunder, paper.lantern, salt.meadow',
          'Morgan: love them, waiting on the post ideas now. going to sleep, night!',
        ].join('\n'),
        audience: privateTo(OWNER),
        personId: OWNER,
        lastId: 'm9',
        lastMs: Date.parse('2026-12-11T13:00:00.000Z'),
      }),
    });
    w.m.node({
      id: 'c1',
      type: 'commitment',
      title: 'first post ideas',
      status: 'open',
      personId: OWNER,
      visibility: privateTo(OWNER),
    });
    w.m.node({
      id: 'd1',
      type: 'deliverable',
      title: 'username list',
      body: 'moonlit.fox, quiet.comet, velvet.thunder, paper.lantern, salt.meadow',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
      createdAt: '2026-12-11T12:00:00.000Z',
    });
    w.m.node({
      id: 'd2',
      type: 'deliverable',
      title: 'the long essay',
      body: 'chapters about lighthouses, tides and gulls',
      status: 'ready',
      personId: OWNER,
      visibility: privateTo(OWNER),
      createdAt: '2026-12-11T12:00:00.000Z',
    });
    w.llm.enqueue(
      JSON.stringify({
        situations: [
          { title: 'Morgan is waiting on the post ideas', ends_in_minutes: null, concerns: 'c1' },
          { title: 'Morgan went to sleep', ends_in_minutes: 480, away: true, concerns: 'nope' },
        ],
        commitments: [],
        // d2 is claimed but its words are not in the conversation: not marked.
        handed_over: ['d1', 'd2'],
      }),
    );
    w.loop.start();
    w.loop.noteActivity({ lane: 'discord:dm:1', personId: OWNER, audience: privateTo(OWNER) });
    await w.clock.advanceAsync(3 * 60_000);
    const waits = w.m.nodes.find((n) => n.title === 'Morgan is waiting on the post ideas');
    expect(w.m.edges).toContainEqual({ fromId: waits?.id, toId: 'c1', kind: 'concerns' });
    expect(w.m.edges.filter((e) => e.kind === 'concerns')).toHaveLength(1);
    expect(w.m.nodes.find((n) => n.title === 'Morgan went to sleep')?.data).toMatchObject({
      away: true,
    });
    expect(w.m.delivered).toEqual([{ ids: ['d1'], messageId: 'm9' }]);
    expect(w.m.nodes.find((n) => n.id === 'd2')?.status).toBe('ready');
  });
});

describe('the step prompt', () => {
  it('lists the refusals and the unanswered messages it is given, compactly', async () => {
    const clock = createFakeClock(START);
    const m = stubMind(clock);
    const llm = scriptedLlm();
    llm.enqueue(JSON.stringify({ actions: [{ kind: 'rest' }] }));
    const step = createMindStep({
      llm: llm.provider,
      mind: m.mind,
      k: 10,
      timezone: 'Europe/Budapest',
      nameOf: () => 'Morgan',
    });
    await step(
      { ...stim('w', 'wake', 3), id: 's1', count: 1, depth: 0, enqueuedAt: START },
      clock.nowMs(),
      undefined,
      {
        refusals: [
          {
            kind: 'content_step',
            target: ['s1'],
            code: 'wrong_type',
            atMs: Date.parse(START) - 20 * 60_000,
          },
        ],
        unanswered: [
          {
            personId: OWNER,
            kind: 'reach_out',
            ids: ['h1'],
            atMs: Date.parse(START) - 60 * 60_000,
          },
        ],
      },
    );
    const sent = JSON.stringify(llm.lastRequest());
    expect(sent).toContain('- content_step s1: wrong_type (20 min ago (13:40))');
    expect(sent).toContain(`- to Morgan (${OWNER}): reach_out about h1, 1 h 0 min ago (13:00)`);
    expect(sent).toContain('never propose the same action on the same node again');
  });
});
