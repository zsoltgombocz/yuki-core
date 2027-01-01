import type { Visibility } from '@yuki/events';

/**
 * What the monitor endpoints need from the parts of the runtime that own the live state:
 * the loop (stimulus queue, wakes, sense adapters) and the mind store (a person's "now").
 * Each provider is optional: without one the endpoint answers an empty but valid document
 * (or derives what it can from the database), so the API never depends on a part that is
 * not running here.
 */

/** A stimulus as the loop's queue holds it (the fields the monitor shows). */
export type StimulusView = {
  key: string;
  kind: string;
  priority: number;
  dueAt: string;
  nodeId?: string | undefined;
  personId?: string | undefined;
  /** A short line written by code (never model or user text). */
  summary?: string | undefined;
  audience: Visibility;
};

/**
 * The loop's queue, read-only. The loop implements it; the API only reads.
 */
export interface StimulusQueueView {
  /** Stimuli waiting, in the order the loop will take them. */
  pending(): readonly StimulusView[];
  /** The stimulus being worked on now, if any. */
  running(): { key: string; kind: string; startedAt: string; nodeId?: string } | undefined;
  /** Her next self-scheduled wake, if any. */
  nextWake(): { at: string; why: string } | undefined;
}

/** Health of one sense adapter. */
export type FrontHealth = {
  /** FRONT_SOURCES value: discord_text, discord_dm, web_talk, voice, twitch_chat, vision, … */
  source: string;
  name?: string | undefined;
  connected: boolean;
  lastEventAt?: string | undefined;
  /** Percepts received but not yet taken by the loop. */
  backlog?: number | undefined;
  /** A short code-written line ("reconnecting", "rate limited"). */
  detail?: string | undefined;
};

/** The sense adapters' health, read-only. The loop (percept bus) implements it. */
export interface FrontsProvider {
  fronts(): readonly FrontHealth[];
}

/**
 * The fields of a mind node the monitor reads. Structural, so the mind store's own node type
 * fits without a mapping (every field beyond `id`, `type`, `title`, `status`, `visibility`
 * and the timestamps is optional).
 */
export type MindNodeLike = {
  id: string;
  type: string;
  title: string;
  body?: string | undefined;
  status: string;
  phase?: string | null | undefined;
  score?: number | null | undefined;
  activation?: number | null | undefined;
  dueAt?: string | null | undefined;
  endsAt?: string | null | undefined;
  deliveredAt?: string | null | undefined;
  groundId?: string | null | undefined;
  people?: readonly { personId: string; role: string }[] | undefined;
  personId?: string | null | undefined;
  createdAt: string;
  updatedAt: string;
  visibility: Visibility;
};

/** A person's "now" as the mind store gives it. */
export type PersonNowLike = {
  commitments: readonly MindNodeLike[];
  deliverables: readonly MindNodeLike[];
  situations: readonly MindNodeLike[];
  asks: readonly MindNodeLike[];
  facts: readonly MindNodeLike[];
  impression: MindNodeLike | null;
};

/** The part of the mind store the API reads (the store's `personNow`). */
export interface MindNowReader {
  personNow(personId: string, audience: Visibility, nowMs: number): PersonNowLike;
}

/** Live update information for the "needs you" list. */
export type UpdateInfo = { available: string; current: string; at?: string | undefined };

/** Every optional provider of the monitor endpoints. */
export type MindApiProviders = {
  stimuli?: StimulusQueueView;
  fronts?: FrontsProvider;
  mind?: MindNowReader;
  /** A newer core release, when the daemon knows of one. */
  update?: () => UpdateInfo | undefined;
  /**
   * The last doctor check the daemon knows of (an automatic one, or the last run from the
   * web); undefined when none.
   */
  doctor?: () => DoctorSummary | undefined;
  /** The loop's counts of the local day (steps, stimuli held back); undefined when it does not run. */
  today?: () => LoopToday | undefined;
  /**
   * Things a running part knows need the owner (e.g. the month's X reading cap reached);
   * titles and details written by code.
   */
  attention?: () => readonly ExtraAttention[];
};

/** One "needs you" item from a running part (see {@link MindApiProviders.attention}). */
export type ExtraAttention = {
  /** Stable: the kind and what it is about (e.g. `budget:x_month`). */
  id: string;
  kind: 'budget' | 'capability_gap';
  severity: 'info' | 'warn' | 'alert';
  title: string;
  detail: string | null;
  at: string | null;
  visibility: Visibility;
};

/** The loop's counts of one local day. */
export type LoopToday = { day: string; steps: number; deferred: number };

/** The outcome of one doctor check. */
export type DoctorSummary = { at: string; passed: number; failed: string[]; automatic: boolean };
