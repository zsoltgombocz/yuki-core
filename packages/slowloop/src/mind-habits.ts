import { completeStructured, type LlmProvider } from '@yuki/llm';
import type { Clock, Logger } from '@yuki/kernel';
import {
  createTaint,
  PUBLIC,
  type Audience,
  type MindNode,
  type MindRepository,
  type Taint,
} from '@yuki/memory';
import { z } from 'zod';
import { ACTIVITIES, type Activity } from './activities.js';

/** How a habit run felt to her: the only signal that strengthens or weakens a habit. */
export type HabitRating = 'enjoyed' | 'learned' | 'dull';

/** Rating → value in the moving average. */
export const RATING_VALUE: Readonly<Record<HabitRating, number>> = {
  enjoyed: 0.8,
  learned: 1,
  dull: 0.1,
};
/** Below this strength after {@link HABIT_MIN_RUNS} runs, her own habit ends. */
export const HABIT_END_BELOW = 0.15;
/** Runs before a habit can end. */
export const HABIT_MIN_RUNS = 5;
/** Built-in habits never go below this. */
export const BUILTIN_FLOOR = 0.2;

/** What a built-in habit asks for (the old inner activities). */
export const BUILTIN_TASKS: Readonly<Record<Activity, string>> = {
  reflect: 'Think over your day and yourself: what you noticed, what you feel about it.',
  people_threads:
    "Review this person's open threads: close what is resolved, and if something they said makes you curious, add a curiosity (remember, kind curiosity).",
  voice_check:
    'Look at a few of your recent messages and check them against how you want to sound.',
  connect_two_notes:
    'Pick two of your notes (notes_list shows them, notes_read opens one) and find a real connection between them; write it down as a note.',
  my_day:
    'Look at what your Today and logs show about your own day so far and say what you think of it. Only what they show: no activities they do not record.',
  own_question:
    'Follow a question of your own: look it up if needed and write what you found as a note.',
  creative: 'Make something small: a few lines, an idea, a sketch in words. Save it as a note.',
};

const runSchema = z.object({
  at: z.string(),
  rating: z.enum(['enjoyed', 'learned', 'dull']).optional(),
});
const habitDataSchema = z.object({
  builtin: z.enum(ACTIVITIES).optional(),
  task: z.string().default(''),
  every_hours: z.number().nonnegative().default(0),
  /** Local hours [from, to) it may run in; absent: any time outside quiet hours. */
  window: z.tuple([z.number().int().min(0).max(23), z.number().int().min(1).max(24)]).optional(),
  tools: z.array(z.string()).default([]),
  why: z.string().default(''),
  runs: z.array(runSchema).default([]),
});
/** A habit's data. */
export type HabitData = z.infer<typeof habitDataSchema>;

/** A habit's data, read leniently. */
export function habitData(node: Pick<MindNode, 'data'>): HabitData {
  const r = habitDataSchema.safeParse(node.data);
  return r.success ? r.data : habitDataSchema.parse({});
}

/** The next strength after a rating: `0.7·s + 0.3·v`. */
export function nextStrength(s: number, rating: HabitRating): number {
  return 0.7 * s + 0.3 * RATING_VALUE[rating];
}

/** Activity log notices of habits (ids and codes only). */
export type HabitNotice = {
  type: 'mind_habit';
  node: string;
  change: 'started' | 'changed' | 'paused' | 'resumed' | 'dropped' | 'ended';
  runId?: string;
};

/** Dependencies of {@link createHabits}. */
export type HabitDeps = {
  mind: MindRepository;
  llm: LlmProvider;
  config: { max_active: number; max_share: number };
  /** Starting strengths of the built-ins (the old activity weights, mapped). */
  startWeights: Record<Activity, number>;
  /** Tools that exist (a habit may name only these). */
  toolNames: () => readonly string[];
  clock: Clock;
  logger: Logger;
  notify: (n: HabitNotice) => void;
};

/** A habit her tool or a run asks for. */
export type HabitInput = {
  title: string;
  task: string;
  every_hours?: number;
  window?: [number, number];
  tools?: string[];
  why: string;
};

/** Why a habit change was refused. */
export type HabitRefusal =
  'too_many' | 'unknown_tool' | 'messages_people' | 'not_found' | 'builtin' | 'invalid';

/** Her habits: routines as data. */
export interface Habits {
  /** Create the built-ins once (idempotent). */
  seed(): void;
  /** Active habits the audience may see. */
  active(audience: Audience): MindNode[];
  /** Habits she keeps (active or paused) that the audience may see. */
  kept(audience: Audience): MindNode[];
  /**
   * Pick a due habit by strength (weighted), skipping one at its share of
   * the last 48 hours' heartbeats; undefined when none is due.
   */
  pick(
    audience: Audience,
    heartbeats48h: number,
    random: () => number,
    localHour: number,
  ): MindNode | undefined;
  /** Record a run (before the rating). */
  ran(id: string, audience: Audience, runId?: string): void;
  /** Rate the last run with one utility call that sees only the habit and what she did (never anyone's reaction). */
  rate(
    id: string,
    audience: Audience,
    did: string,
    runId?: string,
  ): Promise<HabitRating | undefined>;
  /** Apply a rating: strength moves, a weak own habit ends. */
  applyRating(id: string, audience: Audience, rating: HabitRating, runId?: string): void;
  create(
    input: HabitInput,
    taint: Taint,
    runId?: string,
  ): { ok: true; id: string } | { ok: false; code: HabitRefusal };
  change(
    id: string,
    patch: Partial<HabitInput>,
    audience: Audience,
    taint: Taint,
    runId?: string,
  ): { ok: true } | { ok: false; code: HabitRefusal };
  setStatus(
    id: string,
    status: 'active' | 'paused' | 'dropped',
    why: string,
    audience: Audience,
    taint: Taint,
    runId?: string,
  ): { ok: true } | { ok: false; code: HabitRefusal };
}

const HOUR_MS = 3_600_000;
const WINDOW_MS = 48 * HOUR_MS;
/** Tools that would message people: never in a habit (messages go through outreach). */
const MESSAGING_TOOLS = new Set(['send_message', 'reply', 'dm']);

const ratingSchema = z.object({ rating: z.enum(['enjoyed', 'learned', 'dull']) });

/** Create the {@link Habits}. */
export function createHabits(deps: HabitDeps): Habits {
  const now = () => deps.clock.now();
  const list = (audience: Audience, statuses: string[]) =>
    deps.mind.list(audience, { types: ['habit'], statuses, order: 'score', limit: 100 });
  const checkTools = (tools: readonly string[]): HabitRefusal | undefined => {
    if (tools.some((t) => MESSAGING_TOOLS.has(t))) return 'messages_people';
    const known = new Set(deps.toolNames());
    return tools.some((t) => !known.has(t)) ? 'unknown_tool' : undefined;
  };
  const meta = (runId?: string) => (runId !== undefined ? { runId } : {});

  return {
    seed() {
      const existing = new Set(
        list(PUBLIC, ['active', 'paused', 'ended', 'archived']).map((n) => habitData(n).builtin),
      );
      const max = Math.max(...Object.values(deps.startWeights), 0);
      for (const a of ACTIVITIES) {
        if (existing.has(a)) continue;
        const w = deps.startWeights[a];
        const strength = max > 0 ? Math.max(BUILTIN_FLOOR, (w / max) * 0.8) : BUILTIN_FLOOR;
        deps.mind.createNode(
          {
            type: 'habit',
            title: a.replace(/_/g, ' '),
            body: BUILTIN_TASKS[a],
            // A weight of 0 turned an activity off: it starts paused.
            status: w > 0 ? 'active' : 'paused',
            score: strength,
            data: {
              builtin: a,
              task: BUILTIN_TASKS[a],
              every_hours: 0,
              tools: [],
              why: 'built in',
              runs: [],
            },
            origin: 'builtin',
          },
          createTaint(PUBLIC),
        );
      }
    },
    active: (audience) => list(audience, ['active']),
    kept: (audience) => list(audience, ['active', 'paused']),
    pick(audience, heartbeats48h, random, localHour) {
      const nowMs = now().getTime();
      const due = list(audience, ['active']).filter((n) => {
        const d = habitData(n);
        const recent = d.runs.filter((r) => nowMs - Date.parse(r.at) < WINDOW_MS);
        const last = d.runs.at(-1);
        if (last && nowMs - Date.parse(last.at) < d.every_hours * HOUR_MS) return false;
        if (d.window && !(localHour >= d.window[0] && localHour < d.window[1])) return false;
        // No habit takes more than its share of the heartbeats of 48 hours.
        return (
          recent.length <
          Math.max(1, Math.floor(deps.config.max_share * Math.max(heartbeats48h, 4)))
        );
      });
      const total = due.reduce((s, n) => s + Math.max(0.01, n.score ?? 0), 0);
      if (total <= 0) return undefined;
      let x = random() * total;
      for (const n of due) {
        x -= Math.max(0.01, n.score ?? 0);
        if (x < 0) return n;
      }
      return due.at(-1);
    },
    ran(id, audience, runId) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'habit') return;
      const d = habitData(n);
      const runs = [...d.runs, { at: now().toISOString() }].slice(-20);
      deps.mind.updateNode(id, { data: { ...n.data, runs } }, audience, createTaint(n.visibility), {
        ...meta(runId),
        event: 'habit_run',
      });
    },
    async rate(id, audience, did, runId) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'habit') return undefined;
      const r = await completeStructured(
        deps.llm,
        {
          messages: [
            {
              role: 'system',
              content:
                'You just did one of your habits. Say honestly how it was for you: enjoyed, learned (you got something out of it), or dull. ' +
                'Only your own experience counts. Answer with JSON {"rating": "enjoyed|learned|dull"}.',
            },
            {
              role: 'user',
              content: `The habit: ${habitData(n).task || n.body}\nWhat you did: ${did.slice(0, 800)}`,
            },
          ],
          maxTokens: 30,
        },
        ratingSchema,
        'habit_rating',
        { role: 'utility', purpose: 'habit_rating', origin: 'mind', ...meta(runId) },
      );
      if (!r.ok) return undefined;
      this.applyRating(id, audience, r.value.rating, runId);
      return r.value.rating;
    },
    applyRating(id, audience, rating, runId) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'habit') return;
      const d = habitData(n);
      const runs = [...d.runs];
      const last = runs.at(-1);
      if (last && last.rating === undefined) runs[runs.length - 1] = { ...last, rating };
      else runs.push({ at: now().toISOString(), rating });
      let s = nextStrength(n.score ?? 0.5, rating);
      const builtin = d.builtin !== undefined;
      if (builtin) s = Math.max(BUILTIN_FLOOR, s);
      const rated = runs.filter((r) => r.rating !== undefined).length;
      const ends = !builtin && s < HABIT_END_BELOW && rated >= HABIT_MIN_RUNS;
      deps.mind.updateNode(
        id,
        {
          score: s,
          data: { ...n.data, runs: runs.slice(-20) },
          ...(ends ? { status: 'ended' } : {}),
        },
        audience,
        createTaint(n.visibility),
        {
          ...meta(runId),
          reason: `rated ${rating}`,
          ...(ends ? { timeline: `a habit faded out: ${n.title}` } : {}),
        },
      );
      if (ends) deps.notify({ type: 'mind_habit', node: id, change: 'ended', ...meta(runId) });
    },
    create(input, taint, runId) {
      const title = input.title.trim().slice(0, 120);
      const task = input.task.trim().slice(0, 600);
      if (title === '' || task === '') return { ok: false, code: 'invalid' };
      const bad = checkTools(input.tools ?? []);
      if (bad) return { ok: false, code: bad };
      const label = taint.current();
      if (!label.ok) return { ok: false, code: 'invalid' };
      if (list(label.value, ['active']).length >= deps.config.max_active)
        return { ok: false, code: 'too_many' };
      const r = deps.mind.createNode(
        {
          type: 'habit',
          title,
          body: task,
          status: 'active',
          score: 0.5,
          data: {
            task,
            every_hours: input.every_hours ?? 0,
            ...(input.window ? { window: input.window } : {}),
            tools: input.tools ?? [],
            why: input.why.slice(0, 300),
            runs: [],
          },
          origin: 'own_thought',
          ...meta(runId),
          timeline: `a new habit: ${title}`,
        },
        taint,
      );
      if (!r.ok) return { ok: false, code: 'invalid' };
      deps.notify({ type: 'mind_habit', node: r.value.id, change: 'started', ...meta(runId) });
      return { ok: true, id: r.value.id };
    },
    change(id, patch, audience, taint, runId) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'habit') return { ok: false, code: 'not_found' };
      const d = habitData(n);
      if (patch.tools) {
        const bad = checkTools(patch.tools);
        if (bad) return { ok: false, code: bad };
      }
      if (d.builtin !== undefined && (patch.task !== undefined || patch.title !== undefined))
        return { ok: false, code: 'builtin' };
      const r = deps.mind.updateNode(
        id,
        {
          ...(patch.title !== undefined ? { title: patch.title.slice(0, 120) } : {}),
          ...(patch.task !== undefined ? { body: patch.task.slice(0, 600) } : {}),
          data: {
            ...n.data,
            ...(patch.task !== undefined ? { task: patch.task.slice(0, 600) } : {}),
            ...(patch.every_hours !== undefined ? { every_hours: patch.every_hours } : {}),
            ...(patch.window !== undefined ? { window: patch.window } : {}),
            ...(patch.tools !== undefined ? { tools: patch.tools } : {}),
          },
        },
        audience,
        taint,
        { ...meta(runId), reason: patch.why?.slice(0, 300) ?? 'changed' },
      );
      if (!r.ok) return { ok: false, code: 'invalid' };
      deps.notify({ type: 'mind_habit', node: id, change: 'changed', ...meta(runId) });
      return { ok: true };
    },
    setStatus(id, status, why, audience, taint, runId) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'habit') return { ok: false, code: 'not_found' };
      // Built-ins can be weighted down or paused, never dropped.
      if (status === 'dropped' && habitData(n).builtin !== undefined)
        return { ok: false, code: 'builtin' };
      if (
        status === 'active' &&
        n.status !== 'active' &&
        list(audience, ['active']).length >= deps.config.max_active
      )
        return { ok: false, code: 'too_many' };
      const r = deps.mind.updateNode(id, { status }, audience, taint, {
        ...meta(runId),
        reason: why.slice(0, 300),
        ...(status === 'dropped' ? { timeline: `dropped a habit: ${n.title}` } : {}),
      });
      if (!r.ok) return { ok: false, code: 'invalid' };
      deps.notify({
        type: 'mind_habit',
        node: id,
        change: status === 'active' ? 'resumed' : status,
        ...meta(runId),
      });
      return { ok: true };
    },
  };
}

/** A habit's rhythm in words: "every 24 h", "every 24 h, 9–21", "whenever it fits". */
export function habitRhythm(node: Pick<MindNode, 'data'>): string {
  const d = habitData(node);
  const every = d.every_hours > 0 ? `every ${String(d.every_hours)} h` : 'whenever it fits';
  return d.window ? `${every}, ${String(d.window[0])}–${String(d.window[1])}` : every;
}
