import { startOfLocalDay, type Clock } from '@yuki/kernel';
import {
  PUBLIC,
  createTaint,
  repeatedContent,
  type Audience,
  type ContentRepository,
  type MindRepository,
  type Taint,
} from '@yuki/memory';

/** Activity log notice of a new content idea of hers (ids only). */
export type ContentIdeaNotice = {
  type: 'content_idea';
  item: string;
  node: string;
  runId?: string;
};

/** Dependencies of {@link createContentIdeas}. */
export type ContentIdeasDeps = {
  content: Pick<ContentRepository, 'create' | 'ownIdeasSince' | 'list'>;
  mind: Pick<MindRepository, 'get'>;
  config: { ideas_per_day: number; timezone: string };
  clock: Clock;
  notify: (n: ContentIdeaNotice) => void;
};

/** A content idea from her inner life (a thought tick, a project step). */
export type ContentIdeaInput = {
  /** The mind node it comes from: one of her projects or curiosities. */
  from: string;
  kind: 'post' | 'thread' | 'short_video';
  pitch: string;
};

/** Her own content ideas, under the daily cap. */
export interface ContentIdeas {
  /**
   * Add an idea to the hub (status `idea`, waiting for the owner). Only from a
   * public moment and a public project or curiosity (content is public); a
   * video only from a project. Returns the item id, or undefined when refused.
   */
  propose(
    input: ContentIdeaInput,
    ctx: { audience: Audience; taint: Taint; runId?: string },
  ): string | undefined;
}

/** A pitch cut to a title. */
function titleOf(pitch: string): string {
  const one = pitch.replace(/\s+/g, ' ').trim();
  if (one.length <= 80) return one;
  const cut = one.slice(0, 79);
  const space = cut.lastIndexOf(' ');
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Create the {@link ContentIdeas}. */
export function createContentIdeas(deps: ContentIdeasDeps): ContentIdeas {
  return {
    propose(input, ctx) {
      if (ctx.audience.kind !== 'public') return undefined;
      const node = deps.mind.get(input.from, ctx.audience);
      if (node?.visibility.kind !== 'public') return undefined;
      if (node.type !== 'project' && node.type !== 'curiosity') return undefined;
      if (input.kind === 'short_video' && node.type !== 'project') return undefined;
      const pitch = input.pitch.trim();
      if (pitch.length < 10) return undefined;
      const now = deps.clock.now();
      const since = startOfLocalDay(now, deps.config.timezone).toISOString();
      if (deps.content.ownIdeasSince(since) >= deps.config.ideas_per_day) return undefined;
      // A topic already posted or in the hub is not proposed again.
      if (
        repeatedContent(deps.content.list(PUBLIC, { kinds: ['post', 'thread'], limit: 500 }), {
          title: titleOf(pitch),
          pitch,
        })
      )
        return undefined;
      const r = deps.content.create(
        {
          kind: input.kind,
          platforms: input.kind === 'short_video' ? [] : ['x'],
          title: titleOf(pitch),
          pitch,
          status: 'idea',
          origin: 'own_thought',
          source: {
            type: node.type === 'project' ? 'mind_project' : 'mind_curiosity',
            ref: node.id,
          },
          from: [node.id],
          ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
        },
        // An idea is as strict as the moment and the node it came from (both public here).
        createTaint(ctx.audience),
      );
      if (!r.ok) return undefined;
      deps.notify({
        type: 'content_idea',
        item: r.value.id,
        node: node.id,
        ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
      });
      return r.value.id;
    },
  };
}
