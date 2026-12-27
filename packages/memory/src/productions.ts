import { err, ok, type AppError, type Clock, type IdGenerator, type Result } from '@yuki/kernel';
import { z } from 'zod';
import type { Db } from './db.js';

/** States of a production, in the order a good one goes through them, then the side states. */
export const PRODUCTION_STATES = [
  'idea_accepted',
  'researching',
  'scripting',
  'fact_check',
  'script_review',
  'producing',
  'video_review',
  'approved',
  'published',
  'revising',
  'deferred',
  'rejected',
  'failed',
] as const;
/** A production state. */
export type ProductionState = (typeof PRODUCTION_STATES)[number];

/** Who moved a production. */
export type ProductionActor = 'owner' | 'yuki' | 'system';

/**
 * The moves a production may make. Anything not listed is refused, so a
 * production cannot skip the fact check or the owner's review.
 */
export const PRODUCTION_MOVES: Readonly<Record<ProductionState, readonly ProductionState[]>> = {
  idea_accepted: ['researching', 'deferred', 'rejected', 'failed'],
  researching: ['scripting', 'failed', 'rejected'],
  scripting: ['fact_check', 'failed', 'rejected'],
  revising: ['fact_check', 'failed', 'rejected'],
  fact_check: ['script_review', 'revising', 'failed', 'rejected'],
  script_review: ['producing', 'revising', 'rejected'],
  producing: ['video_review', 'failed', 'rejected'],
  video_review: ['approved', 'revising', 'rejected'],
  approved: ['published'],
  published: [],
  deferred: ['researching', 'rejected'],
  rejected: [],
  // The owner may send a failed production back with a note.
  failed: ['revising', 'researching', 'rejected'],
};

/**
 * The status of a production's video item (a content node of kind
 * `short_video`) for each production state: the item follows its production.
 */
export const PRODUCTION_CONTENT_STATUS: Readonly<Record<ProductionState, string>> = {
  idea_accepted: 'drafting',
  researching: 'drafting',
  scripting: 'drafting',
  fact_check: 'checking',
  revising: 'revising',
  script_review: 'review',
  // The owner approved the script; the video itself is not made yet.
  producing: 'approved',
  video_review: 'review',
  approved: 'approved',
  published: 'published',
  deferred: 'deferred',
  rejected: 'rejected',
  failed: 'failed',
};

/** A source a production read. */
export const productionSourceSchema = z.object({
  id: z.string().min(1).max(20),
  url: z.string().max(2000),
  title: z.string().max(300).default(''),
  accessedAt: z.string().max(40).optional(),
  note: z.string().max(600).default(''),
});
/** A source a production read. */
export type ProductionSource = z.infer<typeof productionSourceSchema>;

/** One narration line of a script, with what kind of claim it is. */
export const scriptLineSchema = z.object({
  text: z.string().trim().min(1).max(600),
  mark: z.enum(['fact', 'interpretation', 'speculation', 'joke']),
  sources: z.array(z.string().max(20)).max(10).default([]),
});

/** The versioned script package of a production. */
export const scriptPackageSchema = z.object({
  workingTitle: z.string().trim().min(1).max(200),
  format: z.string().trim().max(80).default(''),
  coreIdea: z.string().trim().max(600).default(''),
  takeaway: z.string().trim().max(400).default(''),
  lines: z.array(scriptLineSchema).min(1).max(80),
  scenes: z
    .array(
      z.object({
        lines: z.array(z.number().int().nonnegative()).max(40).default([]),
        performance: z.string().max(300).default(''),
        visual: z.string().max(400).default(''),
        assets: z.array(z.string().max(300)).max(10).default([]),
        seconds: z.number().nonnegative().max(600).optional(),
      }),
    )
    .max(30)
    .default([]),
  targetSeconds: z.number().int().positive().max(600).optional(),
  onScreenText: z.array(z.string().max(200)).max(30).default([]),
  captions: z.string().max(400).default(''),
  sources: z.array(productionSourceSchema).max(40).default([]),
  reviewNotes: z.string().max(1000).default(''),
});
/** The script package. */
export type ScriptPackage = z.infer<typeof scriptPackageSchema>;

/** The fact check of one revision: per `fact` line (by index). */
export const factCheckSchema = z.object({
  lines: z
    .array(
      z.object({
        line: z.number().int().nonnegative(),
        verdict: z.enum(['supported', 'weak', 'unsupported']),
        reason: z.string().max(400).default(''),
      }),
    )
    .max(80),
});
/** A fact check. */
export type FactCheck = z.infer<typeof factCheckSchema>;

/** What the content filters and the output guard said about a revision. */
export const packageFilterSchema = z.object({
  ok: z.boolean(),
  /** Categories only, never the matched text. */
  hits: z
    .array(
      z.object({
        layer: z.enum(['blocklist', 'topic', 'private']),
        category: z.string().max(80),
      }),
    )
    .max(20)
    .default([]),
  /** Layer 2 could not run (the model call failed): the owner sees it unchecked. */
  unchecked: z.boolean().default(false),
});
/** A filter result. */
export type PackageFilter = z.infer<typeof packageFilterSchema>;

/** A production row. */
export type Production = {
  id: string;
  projectId: string;
  title: string;
  pitch: string;
  format: string | null;
  state: ProductionState;
  revision: number;
  approvedRevision: number | null;
  sources: ProductionSource[];
  /** What the research run found, in her words. */
  research: string | null;
  /** The owner's latest note (ask for changes). */
  note: string | null;
  failure: string | null;
  /** Revisions she made on her own after a fact check or a filter in this round. */
  selfRevisions: number;
  origin: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

/** One revision of the script. */
export type ProductionRevision = {
  revision: number;
  package: ScriptPackage;
  check: FactCheck | null;
  filter: PackageFilter | null;
  runId: string | null;
  createdAt: string;
};

/** One state change. */
export type ProductionEvent = {
  id: number;
  ts: string;
  actor: ProductionActor;
  from: ProductionState | null;
  to: ProductionState;
  reason: string | null;
  runId: string | null;
};

/** Why a production write was refused. */
export type ProductionError = AppError<
  'unknown_production' | 'bad_move' | 'already_exists' | 'stale_state'
>;

/** Productions: short videos from accepted ideas, through script review. */
export interface ProductionRepository {
  /** Start one for a project (state `idea_accepted`); refused while the project has a live one. */
  create(input: {
    projectId: string;
    title: string;
    pitch: string;
    origin: Record<string, unknown>;
    /** Why it was created (default: the owner accepted the video idea). */
    reason?: string;
    /**
     * The video item it belongs to. Absent: an open video idea of the project
     * is linked, or a new video item is made, so every production has one.
     */
    contentId?: string;
  }): Result<Production, ProductionError>;
  get(id: string): Production | undefined;
  /** The live one of a project (not rejected or failed). */
  forProject(projectId: string): Production | undefined;
  list(opts?: { states?: readonly ProductionState[]; limit?: number }): Production[];
  /**
   * Move it, recording who, why and the run. `expect` guards against a move
   * made meanwhile; `patch` updates fields in the same transaction. Moving to
   * the state it is in records a retry.
   */
  move(
    id: string,
    to: ProductionState,
    by: { actor: ProductionActor; reason?: string; runId?: string; expect?: ProductionState },
    patch?: Partial<
      Pick<
        Production,
        | 'format'
        | 'sources'
        | 'research'
        | 'note'
        | 'failure'
        | 'selfRevisions'
        | 'approvedRevision'
      >
    >,
  ): Result<Production, ProductionError>;
  /** Store a new script revision; returns its number. */
  addRevision(id: string, pkg: ScriptPackage, runId: string | undefined): number;
  /** Record the fact check and filters of a revision. */
  setChecks(
    id: string,
    revision: number,
    check: FactCheck | null,
    filter: PackageFilter | null,
  ): void;
  revisions(id: string): ProductionRevision[];
  events(id: string): ProductionEvent[];
  /** Model spend of every run its events name. */
  costUsd(id: string): number;
  /** Formats of the last `n` productions that have one (newest first). */
  recentFormats(n: number): string[];
}

type Row = {
  id: string;
  project_id: string;
  title: string;
  pitch: string;
  format: string | null;
  state: ProductionState;
  revision: number;
  approved_revision: number | null;
  sources_json: string;
  research_json: string | null;
  note: string | null;
  failure: string | null;
  self_revisions: number;
  origin_json: string;
  created_at: string;
  updated_at: string;
};

const sourcesSchema = z.array(productionSourceSchema).catch([]);

/** A JSON column read leniently: a bad value gives undefined (the schema's catch decides). */
function json(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
const originSchema = z.record(z.string(), z.unknown()).catch({});

function toProduction(r: Row): Production {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    pitch: r.pitch,
    format: r.format,
    state: r.state,
    revision: r.revision,
    approvedRevision: r.approved_revision,
    sources: sourcesSchema.parse(json(r.sources_json)),
    research: r.research_json,
    note: r.note,
    failure: r.failure,
    selfRevisions: r.self_revisions,
    origin: originSchema.parse(json(r.origin_json)),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Whether a production in this state is still going (not rejected, failed or published). */
export function isLiveProduction(state: ProductionState): boolean {
  return state !== 'rejected' && state !== 'failed' && state !== 'published';
}

/** Create the {@link ProductionRepository}. */
export function createProductionRepository(
  db: Db,
  deps: { clock: Clock; ids: IdGenerator },
): ProductionRepository {
  const now = () => deps.clock.now().toISOString();
  const get = (id: string): Production | undefined => {
    const r = db.prepare<[string], Row>('SELECT * FROM productions WHERE id = ?').get(id);
    return r ? toProduction(r) : undefined;
  };
  const event = db.prepare<
    [string, string, string, string | null, string, string | null, string | null]
  >(
    'INSERT INTO production_events (production_id, ts, actor, from_state, to_state, reason, run_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const mindEvent = db.prepare(
    'INSERT INTO mind_events (ts, ts_ms, node_id, type, data_json, run_id, visibility_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  type ItemRow = { id: string; status: string; data_json: string; visibility_json: string };
  const itemOf = (productionId: string): ItemRow | undefined =>
    db
      .prepare<[string], ItemRow>(
        "SELECT id, status, data_json, visibility_json FROM mind_nodes WHERE type = 'content' AND json_extract(data_json, '$.productionId') = ?",
      )
      .get(productionId);
  /** The video item follows its production: same move, recorded in the item's history. */
  const followItem = (
    productionId: string,
    to: ProductionState,
    actor: ProductionActor,
    ts: string,
    reason: string | null,
    runId: string | null,
  ): void => {
    const item = itemOf(productionId);
    const status = PRODUCTION_CONTENT_STATUS[to];
    if (!item || item.status === status) return;
    db.prepare(
      'UPDATE mind_nodes SET status = ?, updated_at = ?, last_touched_at = ? WHERE id = ?',
    ).run(status, ts, ts, item.id);
    mindEvent.run(
      ts,
      Date.parse(ts),
      item.id,
      'status',
      JSON.stringify({
        status,
        prev: { status: item.status },
        actor,
        production: to,
        ...(reason !== null ? { reason: reason.slice(0, 300) } : {}),
      }),
      runId,
      item.visibility_json,
    );
  };
  /** Link the production to its video item, or make one. */
  const linkItem = (
    p: { id: string; projectId: string; title: string; pitch: string; owner: boolean },
    contentId: string | undefined,
    ts: string,
  ): void => {
    const status = PRODUCTION_CONTENT_STATUS.idea_accepted;
    const open =
      contentId !== undefined
        ? db
            .prepare<[string], ItemRow>(
              "SELECT id, status, data_json, visibility_json FROM mind_nodes WHERE id = ? AND type = 'content'",
            )
            .get(contentId)
        : db
            .prepare<[string], ItemRow>(
              `SELECT id, status, data_json, visibility_json FROM mind_nodes WHERE type = 'content'
                 AND json_extract(data_json, '$.kind') = 'short_video'
                 AND json_extract(data_json, '$.source.ref') = ?
                 AND json_extract(data_json, '$.productionId') IS NULL
                 AND status IN ('idea', 'deferred') ORDER BY created_at LIMIT 1`,
            )
            .get(p.projectId);
    if (open) {
      let data: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(open.data_json);
        if (parsed !== null && typeof parsed === 'object') data = parsed as Record<string, unknown>;
      } catch {
        // A broken data column is replaced by the link.
      }
      db.prepare(
        'UPDATE mind_nodes SET status = ?, data_json = ?, updated_at = ?, last_touched_at = ? WHERE id = ?',
      ).run(status, JSON.stringify({ ...data, productionId: p.id }), ts, ts, open.id);
      mindEvent.run(
        ts,
        Date.parse(ts),
        open.id,
        'status',
        JSON.stringify({
          status,
          prev: { status: open.status },
          actor: 'owner',
          production: 'idea_accepted',
        }),
        null,
        open.visibility_json,
      );
      return;
    }
    const id = `cp_${p.id}`;
    const vis = JSON.stringify({ kind: 'public' });
    db.prepare(
      `INSERT INTO mind_nodes (id, type, title, body, status, score, data_json, visibility_json, origin,
         person_id, run_id, created_at, updated_at, last_touched_at)
       VALUES (?, 'content', ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    ).run(
      id,
      p.title.slice(0, 120),
      p.pitch.slice(0, 2000),
      status,
      JSON.stringify({
        kind: 'short_video',
        platforms: [],
        source: { type: p.owner ? 'owner' : 'mind_project', ref: p.projectId },
        productionId: p.id,
        currentVersion: 0,
        attentionAt: null,
        notifiedAt: null,
      }),
      vis,
      p.owner ? 'owner' : 'own_thought',
      ts,
      ts,
      ts,
    );
    mindEvent.run(
      ts,
      Date.parse(ts),
      id,
      'created',
      JSON.stringify({ type: 'content', title: p.title.slice(0, 120), status, actor: 'owner' }),
      null,
      vis,
    );
    if (
      db
        .prepare<[string], { id: string }>('SELECT id FROM mind_nodes WHERE id = ?')
        .get(p.projectId)
    )
      db.prepare(
        `INSERT OR IGNORE INTO mind_edges (id, from_id, to_id, kind, uses, visibility_json, created_at, last_used_at)
         VALUES (?, ?, ?, 'spawned_from', 0, ?, ?, ?)`,
      ).run(`ce_${id}`, id, p.projectId, vis, ts, ts);
  };

  return {
    create(input) {
      const live = db
        .prepare<[string], { id: string }>(
          "SELECT id FROM productions WHERE project_id = ? AND state NOT IN ('rejected', 'failed')",
        )
        .get(input.projectId);
      if (live)
        return err({
          code: 'already_exists',
          message: `project ${input.projectId} has production ${live.id}`,
        });
      const id = deps.ids();
      const ts = now();
      db.transaction(() => {
        db.prepare(
          `INSERT INTO productions (id, project_id, title, pitch, state, origin_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'idea_accepted', ?, ?, ?)`,
        ).run(
          id,
          input.projectId,
          input.title.slice(0, 200),
          input.pitch.slice(0, 600),
          JSON.stringify(input.origin),
          ts,
          ts,
        );
        event.run(
          id,
          ts,
          'owner',
          null,
          'idea_accepted',
          input.reason ?? 'the owner accepted the video idea',
          null,
        );
        linkItem(
          {
            id,
            projectId: input.projectId,
            title: input.title,
            pitch: input.pitch,
            owner: input.origin.owner === true,
          },
          input.contentId,
          ts,
        );
      })();
      const p = get(id);
      return p ? ok(p) : err({ code: 'unknown_production', message: id });
    },
    get,
    forProject(projectId) {
      const r = db
        .prepare<[string], Row>(
          "SELECT * FROM productions WHERE project_id = ? AND state NOT IN ('rejected', 'failed') ORDER BY created_at DESC LIMIT 1",
        )
        .get(projectId);
      return r ? toProduction(r) : undefined;
    },
    list(opts = {}) {
      const states = opts.states ?? [];
      const where = states.length > 0 ? `WHERE state IN (${states.map(() => '?').join(', ')})` : '';
      return db
        .prepare<unknown[], Row>(
          `SELECT * FROM productions ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
        )
        .all(...states, opts.limit ?? 200)
        .map(toProduction);
    },
    move(id, to, by, patch = {}) {
      const p = get(id);
      if (!p) return err({ code: 'unknown_production', message: `no production ${id}` });
      if (by.expect !== undefined && p.state !== by.expect)
        return err({
          code: 'stale_state',
          message: `production ${id} is ${p.state}, not ${by.expect}`,
        });
      // Staying in the same state records a retry (with its run) without a move.
      if (to !== p.state && !PRODUCTION_MOVES[p.state].includes(to))
        return err({
          code: 'bad_move',
          message: `a production cannot go from ${p.state} to ${to}`,
        });
      const ts = now();
      const sets: string[] = ['state = ?', 'updated_at = ?'];
      const vals: unknown[] = [to, ts];
      const add = (col: string, v: unknown) => {
        sets.push(`${col} = ?`);
        vals.push(v);
      };
      if (patch.format !== undefined) add('format', patch.format);
      if (patch.sources !== undefined) add('sources_json', JSON.stringify(patch.sources));
      if (patch.research !== undefined) add('research_json', patch.research);
      if (patch.note !== undefined) add('note', patch.note);
      if (patch.failure !== undefined) add('failure', patch.failure);
      if (patch.selfRevisions !== undefined) add('self_revisions', patch.selfRevisions);
      if (patch.approvedRevision !== undefined) add('approved_revision', patch.approvedRevision);
      db.transaction(() => {
        db.prepare(`UPDATE productions SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
        event.run(
          id,
          ts,
          by.actor,
          p.state,
          to,
          by.reason?.slice(0, 600) ?? null,
          by.runId ?? null,
        );
        followItem(id, to, by.actor, ts, by.reason ?? null, by.runId ?? null);
      })();
      const after = get(id);
      return after ? ok(after) : err({ code: 'unknown_production', message: id });
    },
    addRevision(id, pkg, runId) {
      const ts = now();
      return db.transaction(() => {
        const row = db
          .prepare<[string], { revision: number }>('SELECT revision FROM productions WHERE id = ?')
          .get(id);
        const next = (row?.revision ?? 0) + 1;
        db.prepare(
          'INSERT INTO production_revisions (production_id, revision, package_json, run_id, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(id, next, JSON.stringify(pkg), runId ?? null, ts);
        db.prepare(
          'UPDATE productions SET revision = ?, format = ?, updated_at = ? WHERE id = ?',
        ).run(next, pkg.format === '' ? null : pkg.format, ts, id);
        return next;
      })();
    },
    setChecks(id, revision, check, filter) {
      db.prepare(
        'UPDATE production_revisions SET check_json = ?, filter_json = ? WHERE production_id = ? AND revision = ?',
      ).run(
        check ? JSON.stringify(check) : null,
        filter ? JSON.stringify(filter) : null,
        id,
        revision,
      );
    },
    revisions(id) {
      return db
        .prepare<
          [string],
          {
            revision: number;
            package_json: string;
            check_json: string | null;
            filter_json: string | null;
            run_id: string | null;
            created_at: string;
          }
        >('SELECT * FROM production_revisions WHERE production_id = ? ORDER BY revision')
        .all(id)
        .flatMap((r) => {
          const pkg = scriptPackageSchema.safeParse(json(r.package_json));
          if (!pkg.success) return [];
          const check = r.check_json ? factCheckSchema.safeParse(json(r.check_json)) : undefined;
          const filter = r.filter_json
            ? packageFilterSchema.safeParse(json(r.filter_json))
            : undefined;
          return [
            {
              revision: r.revision,
              package: pkg.data,
              check: check?.success ? check.data : null,
              filter: filter?.success ? filter.data : null,
              runId: r.run_id,
              createdAt: r.created_at,
            },
          ];
        });
    },
    events(id) {
      return db
        .prepare<
          [string],
          {
            id: number;
            ts: string;
            actor: ProductionActor;
            from_state: ProductionState | null;
            to_state: ProductionState;
            reason: string | null;
            run_id: string | null;
          }
        >('SELECT * FROM production_events WHERE production_id = ? ORDER BY id')
        .all(id)
        .map((e) => ({
          id: e.id,
          ts: e.ts,
          actor: e.actor,
          from: e.from_state,
          to: e.to_state,
          reason: e.reason,
          runId: e.run_id,
        }));
    },
    costUsd(id) {
      const r = db
        .prepare<[string, string], { cost: number | null }>(
          `SELECT sum(cost_usd) AS cost FROM llm_calls WHERE run_id IN (
             SELECT run_id FROM production_events WHERE production_id = ? AND run_id IS NOT NULL
             UNION SELECT run_id FROM production_revisions WHERE production_id = ? AND run_id IS NOT NULL)`,
        )
        .get(id, id);
      return r?.cost ?? 0;
    },
    recentFormats(n) {
      return db
        .prepare<[number], { format: string }>(
          'SELECT format FROM productions WHERE format IS NOT NULL ORDER BY created_at DESC LIMIT ?',
        )
        .all(n)
        .map((r) => r.format);
    },
  };
}
