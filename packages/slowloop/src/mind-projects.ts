import type { Clock } from '@yuki/kernel';
import type { Audience, MindNode, MindRepository, Taint } from '@yuki/memory';
import { z } from 'zod';

/** A project's video idea, proposed to the owner (`data.video`). */
export type VideoIdea = {
  status: 'proposed' | 'accepted' | 'deferred' | 'declined';
  pitch: string;
  proposedAt: string;
  decidedAt?: string;
};

/** Activity log notices of projects (ids and codes only). */
export type ProjectNotice =
  | {
      type: 'mind_project';
      node: string;
      change: 'started' | 'finished' | 'dropped';
      runId?: string;
    }
  | { type: 'mind_video_idea'; node: string; runId?: string };

/** Dependencies of {@link createProjects}. */
export type ProjectDeps = {
  mind: MindRepository;
  config: { max_active: number };
  clock: Clock;
  notify: (n: ProjectNotice) => void;
};

/** Her projects: things she works on across days, with dated progress notes. */
export interface Projects {
  /** The active projects she can see in an audience, most recently touched first. */
  active(audience: Audience): MindNode[];
  /** Start one; undefined when `max_active` are already active or the write is refused. */
  start(
    input: { title: string; goal: string },
    ctx: { audience: Audience; taint: Taint; runId?: string; origin?: 'own_thought' | 'reading' },
  ): string | undefined;
  /** Add a dated progress note (keeps the last 30). */
  note(id: string, text: string, ctx: { audience: Audience; taint: Taint; runId?: string }): void;
  /** Finish or drop one, with why. */
  close(
    id: string,
    status: 'finished' | 'dropped',
    why: string,
    ctx: { audience: Audience; taint: Taint; runId?: string },
  ): void;
  /**
   * Propose a project to the owner as a video idea (once per project while
   * one is open; public projects only). Nothing is produced: the owner
   * accepts, defers or declines.
   */
  proposeVideo(
    id: string,
    pitch: string,
    ctx: { audience: Audience; taint: Taint; runId?: string },
  ): boolean;
  /** The task of a step on a project (a background run with search, fetch and notes). */
  stepTask(node: MindNode, opts?: { notes?: boolean }): string;
}

const MAX_NOTES = 30;

const notesSchema = z.array(z.object({ at: z.string(), text: z.string() })).catch([]);
const videoSchema = z
  .object({
    status: z.enum(['proposed', 'accepted', 'deferred', 'declined']),
    pitch: z.string(),
    proposedAt: z.string(),
    decidedAt: z.string().optional(),
  })
  .optional()
  .catch(undefined);

/** A project's goal (its body when no goal was stored). */
export function goalOf(node: Pick<MindNode, 'data' | 'body'>): string {
  return typeof node.data.goal === 'string' ? node.data.goal : node.body;
}

/** A project's progress notes. */
export function projectNotes(node: Pick<MindNode, 'data'>): { at: string; text: string }[] {
  return notesSchema.parse(node.data.notes ?? []);
}

/** A project's video idea, if any. */
export function videoIdeaOf(node: Pick<MindNode, 'data'>): VideoIdea | undefined {
  return videoSchema.parse(node.data.video) as VideoIdea | undefined;
}

/** The JSON a project step ends with. */
export const PROJECT_STEP_JSON =
  '"project": {"progress": "<one line: what you did on it now>", "finished": true|false, "content_idea": {"kind": "post|thread|short_video", "pitch": "<one or two sentences, if this would make a good post, thread or short video for your audience>"} or null}';

/** What a project step returns. */
export const projectStepSchema = z.object({
  progress: z.string().trim().min(1).max(300),
  finished: z.boolean().default(false),
  content_idea: z
    .object({
      kind: z.enum(['post', 'thread', 'short_video']).default('post'),
      pitch: z.string().trim().min(10).max(600),
    })
    .nullable()
    .optional()
    .catch(undefined),
});

/** Create the {@link Projects}. */
export function createProjects(deps: ProjectDeps): Projects {
  const active = (audience: Audience): MindNode[] =>
    deps.mind.list(audience, {
      types: ['project'],
      statuses: ['active'],
      order: 'touched',
      limit: 50,
    });
  const meta = (ctx: { runId?: string }) => (ctx.runId !== undefined ? { runId: ctx.runId } : {});

  return {
    active,
    start(input, ctx) {
      if (active(ctx.audience).length >= deps.config.max_active) return undefined;
      const title = input.title.trim().slice(0, 120);
      const goal = input.goal.trim().slice(0, 600);
      if (title === '' || goal === '') return undefined;
      const r = deps.mind.createNode(
        {
          type: 'project',
          title,
          body: goal,
          status: 'active',
          score: 0.5,
          data: { goal, notes: [] },
          origin: ctx.origin ?? 'own_thought',
          ...meta(ctx),
          timeline: `started a project: ${title}`,
        },
        ctx.taint,
      );
      if (!r.ok) return undefined;
      deps.notify({ type: 'mind_project', node: r.value.id, change: 'started', ...meta(ctx) });
      return r.value.id;
    },
    note(id, text, ctx) {
      const n = deps.mind.get(id, ctx.audience);
      if (n?.type !== 'project' || n.status !== 'active') return;
      const notes = [
        ...projectNotes(n),
        { at: deps.clock.now().toISOString(), text: text.trim().slice(0, 300) },
      ].slice(-MAX_NOTES);
      deps.mind.updateNode(id, { data: { ...n.data, notes } }, ctx.audience, ctx.taint, {
        ...meta(ctx),
        event: 'progress',
        reason: text.trim().slice(0, 300),
      });
    },
    close(id, status, why, ctx) {
      const n = deps.mind.get(id, ctx.audience);
      if (n?.type !== 'project' || n.status !== 'active') return;
      const r = deps.mind.updateNode(id, { status }, ctx.audience, ctx.taint, {
        ...meta(ctx),
        reason: why.slice(0, 300),
        timeline: `${status === 'finished' ? 'finished' : 'dropped'} the project: ${n.title}`,
      });
      if (r.ok) deps.notify({ type: 'mind_project', node: id, change: status, ...meta(ctx) });
    },
    proposeVideo(id, pitch, ctx) {
      const n = deps.mind.get(id, ctx.audience);
      // A video is public by construction: an idea from a private project could carry private things.
      if (n?.type !== 'project' || n.visibility.kind !== 'public') return false;
      const open = videoIdeaOf(n);
      if (open && (open.status === 'proposed' || open.status === 'accepted')) return false;
      const video: VideoIdea = {
        status: 'proposed',
        pitch: pitch.trim().slice(0, 400),
        proposedAt: deps.clock.now().toISOString(),
      };
      const r = deps.mind.updateNode(id, { data: { ...n.data, video } }, ctx.audience, ctx.taint, {
        ...meta(ctx),
        event: 'video_idea',
        reason: video.pitch,
        timeline: `video idea: ${video.pitch.slice(0, 160)}`,
      });
      if (!r.ok) return false;
      deps.notify({ type: 'mind_video_idea', node: id, ...meta(ctx) });
      return true;
    },
    stepTask(node, opts = {}) {
      const canNote = opts.notes !== false;
      const notes = projectNotes(node).slice(-5);
      return [
        `Work on one of your own projects (id ${node.id}): "${node.title}".`,
        `Its goal: ${goalOf(node)}.`,
        notes.length > 0
          ? `Your last progress notes:\n${notes.map((x) => `- ${x.at.slice(0, 10)}: ${x.text}`).join('\n')}`
          : 'You have not worked on it yet.',
        canNote
          ? 'Take one real step: read something with web_fetch, write or extend a note in your own words. If it is done, say so. If it would make a good post, thread or short video for your audience, pitch it in one or two sentences (nothing is posted or produced without the owner).'
          : 'Take one real step: read something with web_fetch and put what you did in the progress line (this run is private: notes are public, so notes_write is not offered here). If it is done, say so. If it would make a good post, thread or short video for your audience, pitch it in one or two sentences (nothing is posted or produced without the owner).',
      ].join('\n');
    },
  };
}
