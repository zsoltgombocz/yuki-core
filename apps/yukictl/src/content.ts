import { join } from 'node:path';
import { createIdGenerator, type Clock, type Config } from '@yuki/kernel';
import {
  createContentOwnerDesk,
  createPrivateTextSource,
  withoutOwnerOnly,
  openDatabase,
  type ContentError,
} from '@yuki/memory';
import {
  contentApproveParamsSchema,
  contentDecideParamsSchema,
  contentEditParamsSchema,
  contentImageParamsSchema,
  contentNewParamsSchema,
  contentPlanParamsSchema,
  contentPublishParamsSchema,
  listContent,
} from '@yuki/observability';
import { createNgramGuard } from '@yuki/outputs';
import { z } from 'zod';

/** Dependencies of {@link contentCommand}. */
export type ContentCommandDeps = {
  clock: Clock;
  out: (line: string) => void;
  /** The params of an admin action (`content apply`), as JSON text. */
  readInput?: () => string;
  /** The database file; defaults to `{data_dir}/yuki.db`. */
  dbFile?: string;
};

/** The owner's content actions the web sends as admin requests. */
export const CONTENT_ACTIONS = [
  'new',
  'decide',
  'approve',
  'edit',
  'publish',
  'plan',
  'image',
] as const;
/** A content action. */
export type ContentAction = (typeof CONTENT_ACTIONS)[number];

/** What `content apply <action> --json` did (the admin processor reads it). */
export const contentOutcomeSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    id: z.string(),
    status: z.string(),
    message: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unknown_content', 'not_allowed', 'stale', 'invalid', 'failed']),
    message: z.string(),
  }),
]);
/** What `content apply` did. */
export type ContentOutcome = z.infer<typeof contentOutcomeSchema>;

const refused = (e: ContentError): ContentOutcome => ({
  ok: false,
  code:
    e.code === 'unknown_content' ||
    e.code === 'not_allowed' ||
    e.code === 'stale' ||
    e.code === 'invalid'
      ? e.code
      : 'failed',
  message: e.message.slice(0, 300),
});

/**
 * Apply one owner action to the content hub: the only way an item is
 * accepted, approved, withdrawn, edited by the owner or recorded as published.
 * The params are validated with the same schemas the admin request uses.
 */
export function applyContentAction(
  db: ReturnType<typeof openDatabase>,
  config: Pick<Config, 'output_guard' | 'owner'>,
  clock: Clock,
  action: ContentAction,
  params: unknown,
): ContentOutcome {
  const desk = createContentOwnerDesk(db, { clock, ids: createIdGenerator({ clock }) });
  const invalid = (what: string): ContentOutcome => ({
    ok: false,
    code: 'invalid',
    message: `params do not match content ${what}`,
  });
  switch (action) {
    case 'new': {
      const p = contentNewParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      const r = desk.create(p.data);
      return r.ok
        ? { ok: true, id: r.value.id, status: r.value.status, message: 'she starts drafting it' }
        : refused(r.error);
    }
    case 'decide': {
      const p = contentDecideParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      if (p.data.decision === 'changes' && (p.data.note ?? '').trim() === '')
        return { ok: false, code: 'invalid', message: 'say what should change' };
      const r = desk.decide(p.data.id, p.data.decision, p.data.note);
      return r.ok
        ? { ok: true, id: r.value.id, status: r.value.status, message: p.data.decision }
        : refused(r.error);
    }
    case 'approve': {
      const p = contentApproveParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      // Approval makes the text public: the private-text guard runs on it once more. The
      // owner's own private texts (their DM, the item itself) are the owner's to make public.
      const guard = createNgramGuard({
        source: withoutOwnerOnly(createPrivateTextSource(db), config.owner.person_id),
        clock,
        windowDays: config.output_guard.window_days,
      });
      const r = desk.approve(p.data.id, p.data.versionId, p.data.hash, (t) => !guard.check(t).ok);
      return r.ok
        ? {
            ok: true,
            id: r.value.item.id,
            status: r.value.item.status,
            message: `approval ${r.value.approval.id}`,
          }
        : refused(r.error);
    }
    case 'edit': {
      const p = contentEditParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      const r = desk.edit(p.data.id, p.data.baseVersionId, {
        posts: p.data.posts,
        ...(p.data.targetUrl !== undefined ? { targetUrl: p.data.targetUrl } : {}),
        ...(p.data.imageBrief !== undefined ? { imageBrief: p.data.imageBrief } : {}),
      });
      return r.ok
        ? {
            ok: true,
            id: r.value.item.id,
            status: r.value.item.status,
            message: `version ${String(r.value.version.n)}`,
          }
        : refused(r.error);
    }
    case 'publish': {
      const p = contentPublishParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      const r = desk.publish(p.data.id, p.data.approvalId, p.data.platform, p.data.url);
      return r.ok
        ? {
            ok: true,
            id: r.value.item.id,
            status: r.value.item.status,
            message: r.value.existing ? 'already recorded' : `recorded ${p.data.platform}`,
          }
        : refused(r.error);
    }
    case 'plan': {
      const p = contentPlanParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      const r = desk.plan(p.data.id, p.data.day);
      return r.ok
        ? {
            ok: true,
            id: r.value.item.id,
            status: r.value.item.status,
            message:
              r.value.plannedFor !== null ? `planned for ${r.value.plannedFor}` : 'not planned',
          }
        : refused(r.error);
    }
    case 'image': {
      const p = contentImageParamsSchema.safeParse(params);
      if (!p.success) return invalid(action);
      const r = desk.attachImage(
        p.data.id,
        p.data.image === null
          ? null
          : { mime: p.data.image.mime, bytes: Buffer.from(p.data.image.data, 'base64') },
      );
      return r.ok
        ? {
            ok: true,
            id: r.value.item.id,
            status: r.value.item.status,
            message:
              r.value.image !== null
                ? `picture attached (${String(r.value.image.size)} bytes)`
                : 'picture removed',
          }
        : refused(r.error);
    }
  }
}

/** `yukictl content [list] | apply <action> --json` (params as JSON on stdin). */
export function contentCommand(
  config: Config,
  sub: string | undefined,
  arg: string | undefined,
  opts: { json: boolean },
  deps: ContentCommandDeps,
): number {
  const db = openDatabase(deps.dbFile ?? join(config.paths.data_dir, 'yuki.db'));
  try {
    if (sub === undefined || sub === 'list') {
      const list = listContent(db, deps.clock, { limit: 100 });
      if (opts.json) deps.out(JSON.stringify(list));
      else if (list.items.length === 0) deps.out('no content items yet');
      else
        for (const i of list.items)
          deps.out(
            `${i.id}  ${i.status.padEnd(9)} ${i.kind.padEnd(11)} v${String(i.currentVersion)}  ${i.label === 'private' ? '(private) ' : ''}${i.title}${i.attention ? '  ← waits for you' : ''}`,
          );
      return 0;
    }
    if (sub === 'apply' && (CONTENT_ACTIONS as readonly string[]).includes(arg ?? '')) {
      let params: unknown;
      try {
        params = JSON.parse(deps.readInput?.() ?? '');
      } catch {
        const o: ContentOutcome = { ok: false, code: 'invalid', message: 'params are not JSON' };
        deps.out(opts.json ? JSON.stringify(o) : o.message);
        return 1;
      }
      const o = applyContentAction(db, config, deps.clock, arg as ContentAction, params);
      deps.out(
        opts.json ? JSON.stringify(o) : o.ok ? `${o.id}: ${o.status} (${o.message})` : o.message,
      );
      return o.ok ? 0 : 1;
    }
    deps.out(
      'usage: yukictl content [list] [--json] | content apply new|decide|approve|edit|publish|plan|image --json  (params as JSON on stdin)',
    );
    return 2;
  } finally {
    db.close();
  }
}
