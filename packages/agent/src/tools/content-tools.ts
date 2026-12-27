import { z } from 'zod';
import { err, ok, type Result } from '@yuki/kernel';
import type { ContentItem, ContentSourceType } from '@yuki/memory';
import {
  defineTool,
  toolError,
  type AnyTool,
  type ToolContext,
  type ToolFailure,
} from '../tool.js';
import type { BuiltinDeps } from './deps.js';

/**
 * In chat, content tools answer only the owner in the owner's own DM: anywhere
 * else the turn can carry other people's lines, and a request there is not the owner's.
 * Background runs (slow, proactive) are hers.
 */
export function contentAllowed(ownerId: string, ctx: ToolContext): boolean {
  if (ctx.runKind !== 'chat') return true;
  return (
    ctx.turnAuthor?.id === ownerId &&
    ctx.audience.kind === 'private' &&
    ctx.audience.audience.length === 1 &&
    ctx.audience.audience[0] === ownerId
  );
}

const NOT_OWNER = "content is decided with the owner: only in the owner's own DM";

const postsSchema = z
  .array(z.strictObject({ text: z.string().trim().min(1).max(4000) }))
  .min(1)
  .max(25);

/** `content_list`, `content_propose`, `content_draft`: her content hub. None can approve or publish. */
export function contentTools(deps: BuiltinDeps): AnyTool[] {
  const content = deps.content;
  const ownerId = deps.config.owner.person_id;
  const unavailable = (): Promise<Result<string, ToolFailure>> =>
    Promise.resolve(err(toolError('not_available', 'the content hub is not available')));
  const refuse = (): Promise<Result<string, ToolFailure>> =>
    Promise.resolve(err(toolError('not_allowed', NOT_OWNER)));
  /** Reading an item joins its label into the run. */
  const shown = (ctx: ToolContext, items: readonly ContentItem[]): boolean => {
    for (const i of items) if (!ctx.taint.join(i.visibility).ok) return false;
    return true;
  };

  return [
    defineTool({
      name: 'content_list',
      description:
        'Your content hub: your post, thread and reply ideas and drafts and where each stands (idea, drafting, review by the owner, approved, published…). "new" marks what the owner has not heard about from you yet. Nothing here is published by you: the owner approves and posts.',
      runKinds: ['chat', 'proactive', 'slow'],
      schema: z.strictObject({
        status: z
          .enum([
            'idea',
            'drafting',
            'checking',
            'review',
            'revising',
            'approved',
            'published',
            'deferred',
            'rejected',
            'failed',
          ])
          .optional(),
      }),
      timeoutMs: 5000,
      resultCap: 3000,
      execute(args, ctx) {
        if (!content) return unavailable();
        if (!contentAllowed(ownerId, ctx)) return refuse();
        const items = content.repo.list(ctx.audience, {
          ...(args.status !== undefined ? { statuses: [args.status] } : {}),
          limit: 30,
        });
        if (!shown(ctx, items))
          return Promise.resolve(err(toolError('not_allowed', 'those items cannot be shown here')));
        return Promise.resolve(
          ok(
            JSON.stringify(
              items.map((i) => ({
                id: i.id,
                kind: i.kind,
                status: i.status,
                title: i.title,
                new: content.repo.isNew(i, ownerId),
              })),
            ),
          ),
        );
      },
    }),
    defineTool({
      name: 'content_propose',
      description:
        'Add an idea to your content hub: a post, thread or reply for X, with a short title and pitch, and the ids of the mind nodes it comes from ("from"). When the owner asks you for a post in chat, call this in the same turn: it goes straight to drafting. On your own it becomes an idea the owner accepts or not (a few a day at most). Nothing is published by you.',
      runKinds: ['chat', 'slow'],
      schema: z.strictObject({
        kind: z.enum(['post', 'thread', 'reply']),
        title: z.string().trim().min(3).max(120),
        pitch: z.string().trim().min(3).max(600),
        from: z
          .array(z.string().max(64))
          .max(5)
          .optional()
          .describe('Mind node ids it comes from.'),
        target_url: z
          .string()
          .max(2048)
          .optional()
          .describe('For a reply: the post on X it answers.'),
      }),
      timeoutMs: 5000,
      resultCap: 400,
      execute(args, ctx) {
        if (!content) return unavailable();
        if (!contentAllowed(ownerId, ctx)) return refuse();
        const chat = ctx.runKind === 'chat';
        // Content is public: on her own, only a public moment proposes it.
        if (!chat && ctx.audience.kind !== 'public')
          return Promise.resolve(
            err(toolError('private_run', 'content is public: propose it in a public moment')),
          );
        const label = ctx.taint.current();
        if (!label.ok) return Promise.resolve(err(toolError('taint', label.error.message)));
        const nodes = (args.from ?? []).flatMap((id) => {
          const n = content.mind.get(id, label.value);
          return n ? [n] : [];
        });
        let source: ContentSourceType = 'chat';
        if (!chat) {
          const first = nodes.find((n) => n.type === 'project' || n.type === 'curiosity');
          if (!first)
            return Promise.resolve(
              err(
                toolError('from_required', 'name the project or curiosity of yours it comes from'),
              ),
            );
          source = first.type === 'project' ? 'mind_project' : 'mind_curiosity';
          if (content.repo.ownIdeasSince(content.dayStart()) >= content.ideasPerDay)
            return Promise.resolve(
              err(toolError('too_many', 'enough new ideas for today: keep it for tomorrow')),
            );
        }
        const r = content.repo.create(
          {
            kind: args.kind,
            platforms: ['x'],
            title: args.title,
            pitch: args.pitch,
            status: chat ? 'drafting' : 'idea',
            origin: chat ? 'conversation' : 'own_thought',
            source: { type: source, ref: nodes[0]?.id ?? null },
            from: nodes.map((n) => n.id),
            ...(args.target_url !== undefined ? { targetUrl: args.target_url } : {}),
            runId: ctx.runId,
          },
          ctx.taint,
        );
        if (!r.ok) return Promise.resolve(err(toolError(r.error.code, r.error.message)));
        return Promise.resolve(
          ok(JSON.stringify({ ok: true, id: r.value.id, status: r.value.status })),
        );
      },
    }),
    defineTool({
      name: 'content_draft',
      description:
        'Write a version of one of your content items (in drafting, revising or review): the post text (a thread: several posts, each at most 280 characters) and, if a picture would help, one line on what the owner should make. It is checked, then waits for the owner. You cannot approve or publish it.',
      runKinds: ['chat', 'slow'],
      schema: z.strictObject({
        id: z.string().max(64),
        posts: postsSchema,
        image_brief: z.string().max(1000).optional(),
      }),
      timeoutMs: 5000,
      resultCap: 400,
      execute(args, ctx) {
        if (!content) return unavailable();
        if (!contentAllowed(ownerId, ctx)) return refuse();
        const r = content.repo.addVersion(
          args.id,
          {
            posts: args.posts,
            ...(args.image_brief !== undefined ? { imageBrief: args.image_brief } : {}),
            runId: ctx.runId,
          },
          ctx.audience,
          ctx.taint,
        );
        if (!r.ok) return Promise.resolve(err(toolError(r.error.code, r.error.message)));
        return Promise.resolve(
          ok(
            JSON.stringify({
              ok: true,
              id: args.id,
              version: r.value.version.n,
              status: r.value.item.status,
            }),
          ),
        );
      },
    }),
  ];
}
