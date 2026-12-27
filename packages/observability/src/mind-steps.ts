import { z } from 'zod';
import type { Clock } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import { visibilitySql, type Audience, type Db } from '@yuki/memory';
import type { MindStep } from './mind2-contracts.js';
import { label, parse } from './mind-rows.js';

/** One action of a step as the loop records it. */
export type MindStepActionInput = {
  /** The action as chosen: `kind` and its fields (ids, reasons; no user text). */
  action: { kind: string } & Record<string, unknown>;
  accepted: boolean;
  /** Why the code refused it: a code such as `off_menu`, `unknown_node`, `quiet_hours`. */
  reason?: string | undefined;
  /** What happened when it ran: a code such as `delivered`, `queued`, `failed:timeout`. */
  outcome?: string | undefined;
};

/** One step of the loop as it records it (`MindStepLog.record`). */
export type MindStepInput = {
  stimulus: {
    key: string;
    kind: string;
    priority: number;
    dueAt?: string | undefined;
    nodeId?: string | undefined;
    personId?: string | undefined;
  };
  /** Her thought of the step, if she wrote one (her own text; labelled like the step). */
  thought?: string | undefined;
  /** The working set she was shown: ids and scores only. */
  workingSet?:
    | {
        items: readonly { id: string; score: number }[];
        leftOut: readonly { id: string; score: number }[];
      }
    | undefined;
  actions: readonly MindStepActionInput[];
  runId?: string | undefined;
  costUsd?: number | undefined;
  durationMs?: number | undefined;
  /** The step's label: the run's taint at the end of the step. */
  visibility: Visibility;
};

/** The step log: the loop writes every step here, the monitor and the analysis export read it. */
export interface MindStepLog {
  /** Record one step; returns its id. Never throws on bad JSON-able input (fields are clipped). */
  record(step: MindStepInput): number;
  /** Set the outcome of one action of a step once it has run. */
  setOutcome(stepId: number, actionIndex: number, outcome: string): void;
  /** Delete steps older than `beforeMs`; returns how many went. */
  prune(beforeMs: number): number;
}

const THOUGHT_CHARS = 2000;
const CODE_CHARS = 200;
const MAX_SET = 200;

const clip = (s: string | undefined, n: number): string | null =>
  s === undefined ? null : s.length > n ? s.slice(0, n) : s;

/** Create the step log over the database (table `mind_steps`). */
export function createMindStepLog(db: Db, deps: { clock: Clock }): MindStepLog {
  const insert = db.prepare(
    `INSERT INTO mind_steps (ts, ts_ms, stimulus_key, stimulus_kind, priority, due_at, node_id, person_id,
       thought, working_set_json, actions_json, rejected, run_id, cost_usd, duration_ms, visibility_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const actionsOf = db.prepare<[number], { actions_json: string }>(
    'SELECT actions_json FROM mind_steps WHERE id = ?',
  );
  const setActions = db.prepare('UPDATE mind_steps SET actions_json = ? WHERE id = ?');
  return {
    record(step) {
      const now = deps.clock.now();
      const actions = step.actions.map((a) => ({
        action: a.action,
        accepted: a.accepted,
        reason: clip(a.reason, CODE_CHARS),
        outcome: clip(a.outcome, CODE_CHARS),
      }));
      const ws = step.workingSet
        ? JSON.stringify({
            items: step.workingSet.items.slice(0, MAX_SET),
            leftOut: step.workingSet.leftOut.slice(0, MAX_SET),
          })
        : null;
      const r = insert.run(
        now.toISOString(),
        now.getTime(),
        clip(step.stimulus.key, CODE_CHARS),
        clip(step.stimulus.kind, 40),
        Math.trunc(step.stimulus.priority),
        step.stimulus.dueAt ?? null,
        step.stimulus.nodeId ?? null,
        step.stimulus.personId ?? null,
        clip(step.thought, THOUGHT_CHARS),
        ws,
        JSON.stringify(actions),
        actions.some((a) => !a.accepted) ? 1 : 0,
        step.runId ?? null,
        step.costUsd ?? null,
        step.durationMs === undefined ? null : Math.round(step.durationMs),
        JSON.stringify(step.visibility),
      );
      return Number(r.lastInsertRowid);
    },
    setOutcome(stepId, actionIndex, outcome) {
      const row = actionsOf.get(stepId);
      if (!row) return;
      const list = parse(z.array(z.record(z.string(), z.unknown())), row.actions_json, []);
      const a = list[actionIndex];
      if (!a) return;
      a.outcome = clip(outcome, CODE_CHARS);
      setActions.run(JSON.stringify(list), stepId);
    },
    prune(beforeMs) {
      return db.prepare('DELETE FROM mind_steps WHERE ts_ms < ?').run(beforeMs).changes;
    },
  };
}

type StepRow = {
  id: number;
  ts: string;
  stimulus_key: string;
  stimulus_kind: string;
  priority: number;
  due_at: string | null;
  node_id: string | null;
  person_id: string | null;
  thought: string | null;
  working_set_json: string | null;
  actions_json: string;
  run_id: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  visibility_json: string;
};

const scored = z.array(z.strictObject({ id: z.string(), score: z.number() }));
const workingSetJson = z.object({ items: scored, leftOut: scored });
const actionsJson = z.array(
  z.object({
    action: z.record(z.string(), z.unknown()),
    accepted: z.boolean(),
    reason: z.string().nullable().optional(),
    outcome: z.string().nullable().optional(),
  }),
);

const toStep = (r: StepRow): MindStep => ({
  id: r.id,
  at: r.ts,
  stimulus: {
    key: r.stimulus_key,
    kind: r.stimulus_kind,
    priority: r.priority,
    dueAt: r.due_at,
    nodeId: r.node_id,
    personId: r.person_id,
  },
  thought: r.thought,
  workingSet: r.working_set_json === null ? null : parse(workingSetJson, r.working_set_json, null),
  actions: parse(actionsJson, r.actions_json, []).map((a) => ({
    action: a.action,
    accepted: a.accepted,
    reason: a.reason ?? null,
    outcome: a.outcome ?? null,
  })),
  runId: r.run_id,
  costUsd: r.cost_usd,
  durationMs: r.duration_ms,
  visibility: label(r.visibility_json),
});

/** Filter of {@link listMindSteps}. */
export type MindStepFilter = {
  sinceMs?: number;
  untilMs?: number;
  kind?: string;
  rejectedOnly?: boolean;
  /** Steps with an id below this (paging, newest first). */
  beforeId?: number;
  audience?: Audience;
};

/** Steps newest first. */
export function listMindSteps(db: Db, f: MindStepFilter, limit: number): MindStep[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (f.sinceMs !== undefined) {
    where.push('ts_ms >= ?');
    params.push(f.sinceMs);
  }
  if (f.untilMs !== undefined) {
    where.push('ts_ms < ?');
    params.push(f.untilMs);
  }
  if (f.kind !== undefined) {
    where.push('stimulus_kind = ?');
    params.push(f.kind);
  }
  if (f.rejectedOnly === true) where.push('rejected = 1');
  if (f.beforeId !== undefined) {
    where.push('id < ?');
    params.push(f.beforeId);
  }
  if (f.audience) {
    const v = visibilitySql('visibility_json', f.audience);
    where.push(v.sql);
    params.push(...v.params);
  }
  return db
    .prepare<(string | number)[], StepRow>(
      `SELECT * FROM mind_steps ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    )
    .all(...params, limit)
    .map(toStep);
}

/** Steps of a time range, oldest first (the analysis export). */
export function mindStepsBetween(db: Db, sinceMs: number, untilMs: number): MindStep[] {
  return db
    .prepare<[number, number], StepRow>(
      'SELECT * FROM mind_steps WHERE ts_ms >= ? AND ts_ms < ? ORDER BY id',
    )
    .all(sinceMs, untilMs)
    .map(toStep);
}

/** Steps after an id, oldest first (the live timeline). */
export function mindStepsAfter(db: Db, afterId: number, limit: number): MindStep[] {
  return db
    .prepare<[number, number], StepRow>('SELECT * FROM mind_steps WHERE id > ? ORDER BY id LIMIT ?')
    .all(afterId, limit)
    .map(toStep);
}
