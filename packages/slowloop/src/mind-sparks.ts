import type { Clock, PersonId } from '@yuki/kernel';
import { createTaint, type Audience, type MindNode, type MindRepository } from '@yuki/memory';
import { mostRelated } from './mind-rules.js';

/** What made a spark. */
export const SPARK_KINDS = [
  'new_person',
  'surprise',
  'contradiction',
  'reaction',
  'presence',
  'music',
] as const;
/** A spark kind. */
export type SparkKind = (typeof SPARK_KINDS)[number];

/** A spark this strong is logged and cascades. */
export const STRONG_SPARK = 0.7;
/** Open sparks fade after this long without her answering them. */
export const SPARK_TTL_MS = 2 * 86_400_000;

/** What she did about a spark. */
export const SPARK_OUTCOMES = ['nothing', 'curiosity', 'habit', 'project', 'opinion'] as const;
/** A spark outcome. */
export type SparkOutcome = (typeof SPARK_OUTCOMES)[number];

/** Activity log notice of a strong spark (ids and codes only). */
export type SparkNotice = { type: 'mind_spark'; node: string; kind: SparkKind; percent: number };

/** Dependencies of {@link createSparks}. */
export type SparkDeps = {
  mind: MindRepository;
  clock: Clock;
  notify: (n: SparkNotice) => void;
  /** A strong spark's cascade, run at the next tick (once a day per node, depth 1). */
  queueCascade: (id: string, audience: Audience) => void;
};

/** Sparks: when something does not fit the usual. */
export interface Sparks {
  /**
   * Log a spark in a compartment (the label of what caused it). A strong one
   * (≥ {@link STRONG_SPARK}) is logged and queues a cascade over what it links to.
   * A presence spark replaces the person's older open presence spark.
   */
  add(input: {
    kind: SparkKind;
    text: string;
    strength: number;
    audience: Audience;
    personId?: PersonId;
    ref?: string;
    /** What it is grounded on (e.g. the person anchor of the owner whose music it noticed). */
    groundId?: string;
  }): string | undefined;
  /** Open sparks the audience may see, newest first (older ones fade). */
  open(audience: Audience, limit: number): MindNode[];
  /** Record what she did about one, linking it to what it led to. */
  answer(
    id: string,
    outcome: SparkOutcome,
    audience: Audience,
    ledTo?: string,
    note?: string,
  ): void;
}

/** Create the {@link Sparks}. */
export function createSparks(deps: SparkDeps): Sparks {
  return {
    add(input) {
      const strength = Math.max(0, Math.min(1, input.strength));
      const text = input.text.trim().slice(0, 300);
      if (text === '') return undefined;
      const taint = createTaint(input.audience);
      const strong = strength >= STRONG_SPARK;
      const r = deps.mind.createNode(
        {
          type: 'spark',
          title: text.slice(0, 120),
          body: text,
          status: 'open',
          score: strength,
          data: { kind: input.kind, ...(input.ref !== undefined ? { ref: input.ref } : {}) },
          origin: 'spark',
          ...(input.personId !== undefined ? { personId: input.personId } : {}),
          ...(input.groundId !== undefined ? { groundId: input.groundId } : {}),
          ...(strong
            ? { timeline: `something unusual (${input.kind}): ${text.slice(0, 140)}` }
            : {}),
        },
        taint,
      );
      if (!r.ok) return undefined;
      const id = r.value.id;
      // Presence and music change often (every new artist): one open spark of
      // the kind per person, the newest; the older ones fade unanswered.
      if ((input.kind === 'presence' || input.kind === 'music') && input.personId !== undefined)
        for (const old of deps.mind.list(input.audience, {
          types: ['spark'],
          statuses: ['open'],
          personId: input.personId,
          limit: 50,
        }))
          if (old.id !== id && old.data.kind === input.kind)
            deps.mind.updateNode(
              old.id,
              { status: 'faded' },
              input.audience,
              createTaint(old.visibility),
              { reason: 'a newer presence replaced it' },
            );
      // Link it to what it is most about, so a cascade has somewhere to go.
      const near = mostRelated(
        text,
        deps.mind
          .list(input.audience, { order: 'touched', limit: 200 })
          .filter((n) => n.type !== 'spark' && n.status !== 'archived'),
      );
      if (near) deps.mind.link(id, near.id, 'related_to', taint);
      if (strong) {
        deps.notify({
          type: 'mind_spark',
          node: id,
          kind: input.kind,
          percent: Math.round(strength * 100),
        });
        deps.queueCascade(id, input.audience);
      }
      return id;
    },
    open(audience, limit) {
      const nowMs = deps.clock.nowMs();
      const all = deps.mind.list(audience, {
        types: ['spark'],
        statuses: ['open'],
        order: 'created',
        limit: 50,
      });
      const out: MindNode[] = [];
      for (const n of all) {
        if (nowMs - Date.parse(n.createdAt) > SPARK_TTL_MS) {
          deps.mind.updateNode(n.id, { status: 'faded' }, audience, createTaint(n.visibility), {
            reason: 'nothing came of it',
          });
          continue;
        }
        out.push(n);
      }
      return out.slice(0, limit);
    },
    answer(id, outcome, audience, ledTo, note) {
      const n = deps.mind.get(id, audience);
      if (n?.type !== 'spark' || n.status !== 'open') return;
      const taint = createTaint(n.visibility);
      deps.mind.updateNode(
        id,
        {
          status: 'answered',
          data: { ...n.data, outcome },
        },
        audience,
        taint,
        { reason: (note ?? outcome).slice(0, 300) },
      );
      if (ledTo !== undefined) deps.mind.link(ledTo, id, 'triggered_by', taint);
    },
  };
}
