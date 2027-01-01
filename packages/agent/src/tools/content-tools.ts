import { z } from 'zod';
import { err, ok, type Result } from '@yuki/kernel';
import {
  repeatedContent,
  xProfileUrl,
  type ContentItem,
  type ContentSourceType,
} from '@yuki/memory';
import {
  defineTool,
  toolError,
  type AnyTool,
  type ToolContext,
  type ToolFailure,
} from '../tool.js';
import type { BuiltinDeps } from './deps.js';

/**
 * In chat, content tools answer only the owner: in the owner's own DM, or the
 * owner's own turn in a public channel (an item asked for there starts
 * public-labelled). Other people never can, and a group DM or a room turn of
 * several people has no single author to act for. Background runs (slow,
 * proactive) are hers.
 */
export function contentAllowed(ownerId: string, ctx: ToolContext): boolean {
  if (ctx.runKind !== 'chat') return true;
  if (ctx.turnAuthor?.id !== ownerId) return false;
  if (ctx.audience.kind === 'public') return true;
  return ctx.audience.audience.length === 1 && ctx.audience.audience[0] === ownerId;
}

const NOT_OWNER =
  'content is decided with the owner: only when the owner asks, in their DM or in a public channel';

const postsSchema = z
  .array(z.strictObject({ text: z.string().trim().min(1).max(4000) }))
  .min(1)
  .max(25);

/** `content_list`, `content_view`, `content_propose`, `content_draft`: her content hub. None can approve or publish. */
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
        'Your content hub: your post, thread and reply ideas and drafts, and the X accounts you suggested following, and where each stands (idea, drafting, review by the owner, approved, published…; a follow candidate that is published means the owner followed it). "new" marks what the owner has not heard about from you yet. Nothing here is published or followed by you: the owner approves, posts and follows.',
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
                ...(i.kind === 'follow' && i.targetUrl !== null ? { url: i.targetUrl } : {}),
                new: content.repo.isNew(i, ownerId),
              })),
            ),
          ),
        );
      },
    }),
    defineTool({
      name: 'content_view',
      description:
        "Look at one of your content items: its pitch, status, the owner's latest note, and the text of its newest version with what the checks said. Read-only.",
      runKinds: ['chat', 'proactive', 'slow'],
      schema: z.strictObject({ id: z.string().max(64) }),
      timeoutMs: 5000,
      resultCap: 8000,
      execute(args, ctx) {
        if (!content) return unavailable();
        if (!contentAllowed(ownerId, ctx)) return refuse();
        const item = content.repo.get(args.id, ctx.audience);
        if (!item)
          return Promise.resolve(err(toolError('not_found', `no content item ${args.id}`)));
        const version = content.repo.currentVersion(args.id, ctx.audience);
        if (!shown(ctx, [item]) || (version && !ctx.taint.join(version.visibility).ok))
          return Promise.resolve(err(toolError('not_allowed', 'that item cannot be shown here')));
        return Promise.resolve(
          ok(
            JSON.stringify({
              id: item.id,
              kind: item.kind,
              status: item.status,
              title: item.title,
              pitch: item.pitch,
              note: item.note,
              ...(content.hasImage?.(item.id) === true ? { imageAttached: true } : {}),
              version: version
                ? {
                    n: version.n,
                    author: version.author,
                    posts: version.body.posts.map((p) => p.text),
                    imageBrief: version.body.imageBrief,
                    checks: version.checks
                      ? {
                          filter: version.checks.filter.ok,
                          privateGuard: version.checks.privateGuard.ok,
                          length: version.checks.length.ok,
                        }
                      : null,
                  }
                : null,
            }),
          ),
        );
      },
    }),
    defineTool({
      name: 'content_propose',
      description:
        'Add an idea to your content hub: a post, thread or reply for X, with a short title and pitch, and the ids of the mind nodes it comes from ("from"). When the owner asks you for a post in chat (their DM or a public channel), call this in the same turn, one call per post: it goes straight to drafting. Working on a promise to the owner alone counts as asked too. On your own it becomes an idea the owner accepts or not (a few a day at most). Nothing is published by you. ' +
        'Each post is for your public audience and new: check content_list first, and never put in a topic that is already posted or in the hub. A standing wish such as "a few post ideas a day" is not a request for posts now: make it a habit (habit tool) and propose them over the days, no more a day than was asked. Something that only happened to you or the owner (an empty account, a failed search, a chore) is not a post: keep it for yourself (remember). ' +
        'kind "follow" is an account on X worth following: target_url is its profile link (https://x.com/<handle>), the title its name or @handle, the pitch one or two sentences on why. Use it whenever you find or are asked for accounts to follow, one call per account, instead of listing them in a message: the owner sees the link on the Content page and follows it with one click. It is never drafted.',
      runKinds: ['chat', 'slow'],
      schema: z.strictObject({
        kind: z.enum(['post', 'thread', 'reply', 'follow']),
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
          .describe(
            'For a reply: the post on X it answers. For a follow candidate: the profile link (required).',
          ),
        not_a_repeat: z
          .boolean()
          .optional()
          .describe(
            'Only after a maybe_repeat answer, when this post is clearly different from the one named (e.g. the next part of a planned series).',
          ),
      }),
      timeoutMs: 5000,
      resultCap: 400,
      execute(args, ctx) {
        if (!content) return unavailable();
        if (!contentAllowed(ownerId, ctx)) return refuse();
        // Asked by the owner: in their chat, or in a background run working for the owner
        // alone (a promise made in their DM: "message me when the post ideas are ready").
        const forOwner =
          ctx.runKind !== 'chat' &&
          ctx.subject?.id === ownerId &&
          ctx.audience.kind === 'private' &&
          ctx.audience.audience.length === 1 &&
          ctx.audience.audience[0] === ownerId;
        const chat = ctx.runKind === 'chat' || forOwner;
        // Content is public: on her own, only a public moment proposes it.
        if (!chat && ctx.audience.kind !== 'public')
          return Promise.resolve(
            err(toolError('private_run', 'content is public: propose it in a public moment')),
          );
        const label = ctx.taint.current();
        if (!label.ok) return Promise.resolve(err(toolError('taint', label.error.message)));
        // A follow candidate: its profile link, and only once in the hub.
        let targetUrl = args.target_url;
        if (args.kind === 'follow') {
          const profile = args.target_url !== undefined ? xProfileUrl(args.target_url) : undefined;
          if (profile === undefined)
            return Promise.resolve(
              err(
                toolError(
                  'invalid_url',
                  'a follow candidate needs the account’s X profile link: https://x.com/<handle>',
                ),
              ),
            );
          // Her account follows it already (from her last x_following read): nothing to suggest.
          const handle = profile.slice('https://x.com/'.length).toLowerCase();
          if (content.followedHandles?.().has(handle) === true)
            return Promise.resolve(
              err(toolError('already_following', `your X account already follows @${handle}`)),
            );
          const known = content.repo
            .list(label.value, { kinds: ['follow'], limit: 500 })
            .find((i) => i.targetUrl?.toLowerCase() === profile.toLowerCase());
          if (known)
            return Promise.resolve(
              err(
                toolError(
                  'already_in_hub',
                  `that account is already in your hub (${known.status}): ${known.id}`,
                ),
              ),
            );
          targetUrl = profile;
        }
        // A post or thread on a topic already posted or in the hub: she is shown it and decides.
        if ((args.kind === 'post' || args.kind === 'thread') && args.not_a_repeat !== true) {
          const like = repeatedContent(
            content.repo.list(label.value, { kinds: ['post', 'thread'], limit: 500 }),
            { title: args.title, pitch: args.pitch },
          );
          if (like)
            return Promise.resolve(
              err(
                toolError(
                  'maybe_repeat',
                  `this looks like "${like.title}" (${like.status === 'published' ? 'already posted' : like.status}). Pick another topic; only if yours is clearly a different post, call again with not_a_repeat: true.`,
                ),
              ),
            );
        }
        // A reply to a post that already has one in the hub.
        if (args.kind === 'reply' && args.target_url !== undefined) {
          const target = args.target_url.split('?')[0]?.toLowerCase();
          const known = content.repo
            .list(label.value, { kinds: ['reply'], limit: 500 })
            .find(
              (i) =>
                i.status !== 'rejected' &&
                i.status !== 'failed' &&
                i.targetUrl?.split('?')[0]?.toLowerCase() === target,
            );
          if (known)
            return Promise.resolve(
              err(
                toolError(
                  'already_in_hub',
                  `a reply to that post is already in your hub (${known.status}): ${known.id}`,
                ),
              ),
            );
        }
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
            // A follow candidate is never drafted: it waits for the owner's decision.
            status: chat && args.kind !== 'follow' ? 'drafting' : 'idea',
            origin: chat ? 'conversation' : 'own_thought',
            source: { type: source, ref: nodes[0]?.id ?? null },
            from: nodes.map((n) => n.id),
            ...(targetUrl !== undefined ? { targetUrl } : {}),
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
        'Write a version of one of your content items (in drafting, revising or review): the post text (a thread: several posts, each at most 280 characters) and a picture only when it adds something the text cannot (most posts need none). It is checked, then waits for the owner. You cannot approve or publish it.',
      runKinds: ['chat', 'slow'],
      schema: z.strictObject({
        id: z.string().max(64),
        posts: postsSchema,
        image_brief: z
          .string()
          .max(1000)
          .optional()
          .describe(
            'Leave it out unless a picture adds something the text cannot (a joke that needs the visual, a reveal, a scene). Then 2-3 sentences: what is in it (a scene, an object or a place; not necessarily you), how it is framed, its mood; it fits this post. If you are in it, your look stays the same but pose and setting differ from your recent pictures; your profile picture (chin on hand) is not a template for posts.',
          ),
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
