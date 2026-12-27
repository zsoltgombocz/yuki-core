import { join } from 'node:path';
import { createIdGenerator, formatHhMm, localDayKey, type Clock, type Config } from '@yuki/kernel';
import {
  cosine,
  createInfluenceLabelStore,
  createJobRepository,
  createMindAdminPorts,
  createMindRepository,
  createMindStore,
  readMindVectors,
  createProductionRepository,
  createTaint,
  openDatabase,
} from '@yuki/memory';
import { visibilitySchema } from '@yuki/events';
import { z } from 'zod';
import {
  applyMindAdminAction,
  recordAnswered,
  writeInitiative,
  isMindAdminAction,
  mindGraph,
  mindNodeDetail,
  mindThoughts,
  type MindAdminOutcome,
  type MindAdminPortResult,
  type MindAdminPorts,
} from '@yuki/observability';
import { MIND_JOB, WEB_SLOT_JOB, videoIdeaOf } from '@yuki/slowloop';

/** Dependencies of {@link mindCommand}. */
export type MindCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The params of an admin action (`mind apply`), as JSON text. */
  readInput?: () => string;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

const influenceKindSchema = z.enum(['finding', 'thought', 'opinion']);
const influenceValueSchema = z.enum(['uses', 'no', 'unsure']);

/** What `mind label <kind> <run> <item> <label> --json` did (the web's admin request reads it). */
export const labelOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    kind: influenceKindSchema,
    runId: z.string(),
    itemId: z.string(),
    label: influenceValueSchema,
    similarity: z.number().nullable(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_candidate', 'failed']),
    message: z.string(),
  }),
]);
/** What `mind label` did. */
export type LabelOutcome = z.infer<typeof labelOutcomeSchema>;

/**
 * The owner labels one influence candidate: whether the reply of `runId`
 * demonstrably used the finding, the thought or the opinion statement. The
 * candidate must exist (the reply carried that finding or thought, or has a
 * vector to compare with that opinion statement); its similarity is kept with
 * the label. A label changes nothing about her.
 */
export function labelInfluence(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  kind: 'finding' | 'thought' | 'opinion',
  runId: string,
  itemId: string,
  label: 'uses' | 'no' | 'unsure',
): LabelOutcome {
  let similarity: number | null;
  if (kind === 'opinion') {
    const reply = readMindVectors(db, 'reply', [runId]).get(runId);
    const statement = readMindVectors(db, 'opinion', [itemId]).get(itemId);
    if (!reply || !statement)
      return { ok: false, code: 'unknown_candidate', message: 'no such opinion candidate' };
    similarity = Math.round(cosine(reply, statement) * 1000) / 1000;
  } else {
    const row = db
      .prepare<
        [string],
        {
          thought_id: string | null;
          thought_similarity: number | null;
          finding_id: string | null;
          finding_similarity: number | null;
        }
      >(
        'SELECT thought_id, thought_similarity, finding_id, finding_similarity FROM mind_exposure WHERE run_id = ?',
      )
      .get(runId);
    const id = kind === 'finding' ? row?.finding_id : row?.thought_id;
    if (!row || id !== itemId)
      return {
        ok: false,
        code: 'unknown_candidate',
        message: `that reply did not carry this ${kind}`,
      };
    similarity = kind === 'finding' ? row.finding_similarity : row.thought_similarity;
  }
  try {
    createInfluenceLabelStore(db, { clock }).set({ kind, runId, itemId, label, similarity });
  } catch (e) {
    return {
      ok: false,
      code: 'failed',
      message: (e instanceof Error ? e.message : String(e)).slice(0, 300),
    };
  }
  return { ok: true, kind, runId, itemId, label, similarity };
}

/**
 * `yukictl mind [status] | curiosities | thoughts [n] | show <id>`: her mind
 * from the command line (the owner's view: every compartment, labelled).
 */
/** What `mind idea <id> accept|defer|decline --json` did (the web's admin request reads it). */
export const ideaOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    id: z.string(),
    decision: z.enum(['accept', 'defer', 'decline']),
    /** The production an accepted idea became. */
    production: z.string().optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_idea', 'not_public', 'failed']),
    message: z.string(),
  }),
]);
/** What `mind idea` did. */
export type IdeaOutcome = z.infer<typeof ideaOutcomeSchema>;

const DECIDED = { accept: 'accepted', defer: 'deferred', decline: 'declined' } as const;

/**
 * The owner decides a video idea (a project she proposed): accepted,
 * deferred or declined, recorded on the project and on the timeline. Nothing
 * is produced: an accepted idea waits for the production workflow.
 */
export function decideIdea(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  id: string,
  decision: 'accept' | 'defer' | 'decline',
): IdeaOutcome {
  const row = db
    .prepare<[string], { visibility_json: string }>(
      "SELECT visibility_json FROM mind_nodes WHERE id = ? AND type = 'project'",
    )
    .get(id);
  if (!row) return { ok: false, code: 'unknown_idea', message: `no project ${id}` };
  const vis = visibilitySchema.safeParse(JSON.parse(row.visibility_json));
  if (!vis.success) return { ok: false, code: 'failed', message: 'unreadable label' };
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const node = mind.get(id, vis.data);
  const video = node ? videoIdeaOf(node) : undefined;
  if (!node || !video)
    return { ok: false, code: 'unknown_idea', message: `project ${id} has no video idea` };
  // A production is public by construction: a private project cannot become one.
  if (decision === 'accept' && vis.data.kind !== 'public')
    return {
      ok: false,
      code: 'not_public',
      message: `project ${id} is private: it cannot become a video`,
    };
  const r = mind.updateNode(
    id,
    {
      data: {
        ...node.data,
        video: { ...video, status: DECIDED[decision], decidedAt: clock.now().toISOString() },
      },
    },
    vis.data,
    createTaint(vis.data),
    {
      event: 'video_decision',
      reason: `the owner ${DECIDED[decision]} it`,
      timeline: `the owner ${DECIDED[decision]} the video idea: ${node.title}`.slice(0, 200),
    },
  );
  if (!r.ok) return { ok: false, code: 'failed', message: r.error.message.slice(0, 300) };
  if (decision !== 'accept') return { ok: true, id, decision };
  // Accepting hands the idea to a production (exactly one while it is live).
  const productions = createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const live = productions.forProject(id);
  if (live) return { ok: true, id, decision, production: live.id };
  const p = productions.create({
    projectId: id,
    title: node.title,
    pitch: video.pitch,
    origin: {
      node: id,
      proposedAt: video.proposedAt,
      ...(node.runId !== null ? { runId: node.runId } : {}),
    },
  });
  return p.ok
    ? { ok: true, id, decision, production: p.value.id }
    : { ok: false, code: 'failed', message: p.error.message.slice(0, 300) };
}

/** What `mind revert <event id> --json` did (the web's admin request reads it). */
export const revertOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    event: z.number().int(),
    node: z.string(),
    undid: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['not_found', 'not_revertible', 'failed']),
    message: z.string(),
  }),
]);
/** What `mind revert` did. */
export type RevertOutcome = z.infer<typeof revertOutcomeSchema>;

/** The owner undoes one mind event (a change gets its previous values back, a creation is archived). */
export function revertMindEvent(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  eventId: number,
): RevertOutcome {
  const mind = createMindRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const r = mind.revertEvent(eventId);
  return r.ok
    ? { ok: true, event: eventId, node: r.value.nodeId, undid: r.value.event }
    : { ok: false, code: r.error.code, message: r.error.message.slice(0, 300) };
}

/** What `mind apply <action> --json` did (the admin processor reads it). */
export const mindApplyOutcomeSchema = z.strictObject({
  status: z.enum(['applied', 'refused', 'failed']),
  code: z.enum([
    'ok',
    'invalid_request',
    'unknown_action',
    'not_supported',
    'not_found',
    'stale',
    'invalid_transition',
    'not_allowed',
    'mind_failed',
  ]),
  message: z.string(),
});

/** The orchestrator's job state key (its persisted mode lives there). */
const ORCHESTRATOR_STATE = 'orchestrator';

/** A mind store error as an admin refusal. */
const refusal = (e: { code: string; message: string }): MindAdminPortResult => ({
  ok: false,
  error: {
    code:
      e.code === 'not_found'
        ? 'not_found'
        : e.code === 'invalid_move' ||
            e.code === 'invalid_status' ||
            e.code === 'no_move_table' ||
            e.code === 'invalid_state'
          ? 'invalid_transition'
          : e.code === 'not_allowed' || e.code === 'taint_violation'
            ? 'not_allowed'
            : 'failed',
    message: e.message,
  },
});

/**
 * The owner's admin actions on the one mind (`mind_transition`, `capability_decide`,
 * `ask_answer`, `mode_set`), run against the database as the owner: the node keeps its
 * own label, the change is recorded with `actor: owner`. `mode_set` writes the mode the
 * daemon starts with (the admin processor restarts it); a pause of her initiative, or a
 * quiet for some minutes, is written to the jobs state the daemon reads at its next step
 * (it ends by itself). An answer is recorded for the daemon to follow up.
 */
export function applyMindAction(
  db: ReturnType<typeof openDatabase>,
  clock: Clock,
  action: string,
  params: unknown,
): MindAdminOutcome {
  const store = createMindStore(db, { clock, ids: createIdGenerator({ clock }) });
  const admin = createMindAdminPorts(store);
  const ports: MindAdminPorts = {
    transition(p) {
      const label = store.labelOf(p.nodeId);
      const node = label === undefined ? undefined : store.get(p.nodeId, label);
      if (!node) return { ok: false, error: { code: 'not_found', message: `no node ${p.nodeId}` } };
      if (p.from !== undefined && node.status !== p.from)
        return {
          ok: false,
          error: { code: 'stale', message: `${p.nodeId} is ${node.status} now, not ${p.from}` },
        };
      const r = admin.transition(p.nodeId, p.to, p.reason);
      return r.ok
        ? { ok: true, message: `${p.nodeId}: ${node.status} → ${r.value.status}` }
        : refusal(r.error);
    },
    decideCapability(p) {
      if (p.decision === 'defer') {
        const label = store.labelOf(p.id);
        return label !== undefined && store.get(p.id, label)
          ? { ok: true, message: `${p.id}: left for later` }
          : { ok: false, error: { code: 'not_found', message: `no node ${p.id}` } };
      }
      const r = admin.decideCapability(p.id, p.decision, p.note);
      return r.ok ? { ok: true, message: `${p.id}: ${r.value.status}` } : refusal(r.error);
    },
    answerAsk(p) {
      const r = admin.answerAsk(p.askId, p.text);
      // The running daemon follows the answer up (work on the promises it opened again).
      if (r.ok)
        recordAnswered(
          createJobRepository(db, { clock }),
          { askId: p.askId, resumed: r.value.resumed },
          clock.nowMs(),
        );
      return r.ok
        ? {
            ok: true,
            message: `${p.askId}: answered${r.value.resumed.length > 0 ? `; open again: ${r.value.resumed.join(', ')}` : ''}`,
          }
        : refusal(r.error);
    },
    setMode(p) {
      const jobs = createJobRepository(db, { clock });
      const nowMs = clock.nowMs();
      const untilMs = p.minutes !== undefined ? nowMs + p.minutes * 60_000 : null;
      const until = untilMs === null ? '' : ` until ${new Date(untilMs).toISOString()}`;
      // Her initiative, paused or quiet for a while: the daemon reads it at its next step.
      if (p.paused !== undefined) {
        writeInitiative(jobs, { paused: p.paused, untilMs }, nowMs);
        if (p.mode === undefined)
          return {
            ok: true,
            message: p.paused ? `her initiative paused${until}` : 'her initiative resumed',
          };
      }
      if (p.mode === undefined)
        return { ok: false, error: { code: 'not_allowed', message: 'no mode given' } };
      if (p.minutes !== undefined) {
        // A timed quiet is hers alone (no message of her own); the daemon's mode stays.
        if (p.mode !== 'quiet')
          return {
            ok: false,
            error: { code: 'not_allowed', message: 'only quiet can be set for a while' },
          };
        writeInitiative(jobs, { quiet: true, untilMs }, nowMs);
        return { ok: true, message: `quiet${until}` };
      }
      // A mode without an end: the daemon starts with it; a timed quiet ends with it.
      if (p.mode !== 'quiet') writeInitiative(jobs, { quiet: false, untilMs: null }, nowMs);
      const before = jobs.get(ORCHESTRATOR_STATE)?.state;
      const state = typeof before === 'object' && before !== null ? before : {};
      jobs.saveState(ORCHESTRATOR_STATE, { ...state, mode: p.mode });
      return { ok: true, message: `mode ${p.mode} (from the next start)` };
    },
  };
  return applyMindAdminAction(ports, action, params);
}

export function mindCommand(
  config: Config,
  sub: string | undefined,
  arg: string | undefined,
  opts: { json: boolean; decision?: string; rest?: readonly string[] },
  deps: MindCommandDeps,
): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  const tz = config.timezone;
  const when = (iso: string): string =>
    `${localDayKey(new Date(iso), tz)} ${formatHhMm(new Date(iso), tz)}`;
  const tag = (v: { kind: string; audience?: string[] }): string =>
    v.kind === 'public' ? '' : ` (private: ${(v.audience ?? []).join(', ')})`;
  try {
    if (sub === undefined || sub === 'status') {
      const g = mindGraph(db, { nowIso: deps.clock.now().toISOString() });
      const jobs = createJobRepository(db, { clock: deps.clock });
      const state = (jobs.get(MIND_JOB)?.state ?? {}) as { day?: string; ticks?: number };
      // Web hours used today (a use a restart interrupted counts for nothing).
      const day = localDayKey(deps.clock.now(), tz);
      const slot = (jobs.get(WEB_SLOT_JOB)?.state ?? {}) as {
        entries?: { day?: string; status?: string }[];
      };
      const webHours = (slot.entries ?? []).filter(
        (e) => e.day === day && e.status !== 'interrupted',
      ).length;
      const counts: Record<string, number> = {};
      for (const n of g.nodes)
        counts[`${n.type} ${n.status}`] = (counts[`${n.type} ${n.status}`] ?? 0) + 1;
      if (opts.json) {
        deps.out(JSON.stringify({ counts, edges: g.edges.length, ...state, webHours }));
        return 0;
      }
      deps.out(
        `mind ${config.mind.enabled ? 'on' : 'off'}; inner state lines ${config.mind.inner_state ? 'on' : 'off'}; today ${String(state.ticks ?? 0)} ticks, ${String(webHours)} of ${String(config.mind.research.web_slots_per_day)} web hours`,
      );
      for (const [k, v] of Object.entries(counts).sort()) deps.out(`  ${k}: ${String(v)}`);
      deps.out(`  links: ${String(g.edges.length)}`);
      return 0;
    }
    if (sub === 'curiosities') {
      const open = mindGraph(db, { types: ['curiosity'], nowIso: deps.clock.now().toISOString() })
        .nodes.filter((n) => n.status === 'open')
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      if (opts.json) deps.out(JSON.stringify({ items: open }));
      else if (open.length === 0) deps.out('No open curiosities.');
      else
        for (const n of open)
          deps.out(`${n.id}  itch ${(n.score ?? 0).toFixed(2)}  ${n.title}${tag(n.visibility)}`);
      return 0;
    }
    if (sub === 'thoughts') {
      const n = arg !== undefined && /^\d+$/.test(arg) ? Math.min(500, Number(arg)) : 20;
      const page = mindThoughts(db, undefined, n);
      if (opts.json) deps.out(JSON.stringify(page));
      else if (page.items.length === 0) deps.out('No thoughts yet.');
      else
        for (const t of [...page.items].reverse())
          deps.out(`${when(t.ts)}  ${t.text}${tag(t.visibility)}`);
      return 0;
    }
    if (sub === 'show' && arg !== undefined) {
      const d = mindNodeDetail(db, arg);
      if (!d) {
        deps.out(`no node ${arg}`);
        return 1;
      }
      if (opts.json) {
        deps.out(JSON.stringify(d));
        return 0;
      }
      deps.out(
        `${d.node.type} ${d.node.id} (${d.node.status}, score ${String(d.node.score)})${tag(d.node.visibility)}`,
      );
      deps.out(`  ${d.node.body || d.node.title}`);
      for (const e of d.events) deps.out(`  ${when(e.ts)} ${e.type} ${JSON.stringify(e.data)}`);
      for (const r of d.runs) deps.out(`  run ${r.runId} $${r.costUsd.toFixed(4)}`);
      return 0;
    }
    if (sub === 'revert' && arg !== undefined) {
      const id = Number(arg);
      if (!Number.isInteger(id) || id <= 0) {
        deps.out('usage: yukictl mind revert <event id> [--json]');
        return 2;
      }
      const o = revertMindEvent(db, deps.clock, id);
      deps.out(
        opts.json
          ? JSON.stringify(o)
          : o.ok
            ? `event ${String(o.event)} undone (${o.undid} of ${o.node})`
            : `event ${arg}: ${o.message}`,
      );
      return o.ok ? 0 : 1;
    }
    if (sub === 'idea' && arg !== undefined) {
      const d = opts.decision;
      if (d !== 'accept' && d !== 'defer' && d !== 'decline') {
        deps.out('usage: yukictl mind idea <project id> accept|defer|decline [--json]');
        return 2;
      }
      const o = decideIdea(db, deps.clock, arg, d);
      deps.out(
        opts.json
          ? JSON.stringify(o)
          : o.ok
            ? `${arg}: ${DECIDED[d]}${o.production !== undefined ? ` (production ${o.production})` : ''}`
            : `${arg}: ${o.message}`,
      );
      return o.ok ? 0 : 1;
    }
    if (sub === 'apply' && arg !== undefined && isMindAdminAction(arg)) {
      let params: unknown;
      try {
        params = JSON.parse(deps.readInput?.() ?? '');
      } catch {
        const o: MindAdminOutcome = {
          status: 'refused',
          code: 'invalid_request',
          message: 'params are not JSON',
        };
        deps.out(opts.json ? JSON.stringify(o) : o.message);
        return 1;
      }
      const o = applyMindAction(db, deps.clock, arg, params);
      deps.out(opts.json ? JSON.stringify(o) : `${arg}: ${o.message}`);
      return o.status === 'applied' ? 0 : 1;
    }
    if (sub === 'label') {
      const [runId, itemId, value] = opts.rest ?? [];
      const kind = influenceKindSchema.safeParse(arg);
      const label = influenceValueSchema.safeParse(value);
      if (!kind.success || !label.success || runId === undefined || itemId === undefined) {
        deps.out(
          'usage: yukictl mind label finding|thought|opinion <run id> <item id> uses|no|unsure [--json]',
        );
        return 2;
      }
      const o = labelInfluence(db, deps.clock, kind.data, runId, itemId, label.data);
      deps.out(
        opts.json
          ? JSON.stringify(o)
          : o.ok
            ? `${kind.data} ${itemId} in run ${runId}: ${label.data}`
            : `${kind.data} ${itemId} in run ${runId}: ${o.message}`,
      );
      return o.ok ? 0 : 1;
    }
    deps.out(
      'usage: yukictl mind [status] | curiosities | thoughts [n] | show <id> [--json] | idea <id> accept|defer|decline | revert <event id> | label <kind> <run id> <item id> uses|no|unsure | apply mind_transition|capability_decide|ask_answer|mode_set --json (params as JSON on stdin) | export [--from] [--to] [--out]',
    );
    return 2;
  } finally {
    db.close();
  }
}
