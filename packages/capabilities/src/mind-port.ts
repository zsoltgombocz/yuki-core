import type { AppError, PersonId, Result } from '@yuki/kernel';
import type { Visibility } from '@yuki/events';
import type { Audience, Taint } from '@yuki/memory';
import type { CapabilityStatus } from './manifest.js';

/**
 * A mind node as the capability tools read it: the fields every node type has.
 * The mind store's node type has (at least) these.
 */
export type MindNodeView = {
  id: string;
  type: string;
  title: string;
  status: string;
  visibility: Visibility;
  phase?: string | null;
  dueAt?: string | null;
  deliveredAt?: string | null;
};

/** What is going on with one person, read through an audience (the mind store's `personNow`). */
export type PersonNowView = {
  commitments: MindNodeView[];
  deliverables: MindNodeView[];
  situations: MindNodeView[];
  asks: MindNodeView[];
  label: Visibility;
};

/** Her own state, read through an audience (the mind store's `selfNow`). */
export type SelfNowView = {
  focus: MindNodeView[];
  results: MindNodeView[];
  gaps: MindNodeView[];
  capabilities: MindNodeView[];
  label: Visibility;
};

/** What the registry writes for a capability node. */
export type CapabilityNodeInput = {
  capabilityId: string;
  name: string;
  purpose: string;
  version: string;
  tools: string[];
  status: CapabilityStatus;
  /**
   * The last failure in plain words, built from the error code by code (never
   * from the tool's output, which is untrusted data).
   */
  lastError?: string;
};

/**
 * The part of the mind store the capability registry and its tools use. The
 * first five methods are the shared mind store contract; `putCapability` and
 * `introduce` are what the registry needs to keep a capability node and write
 * its introduction episode once.
 */
export interface CapabilityMind {
  /** Count one tool call on its capability node (tool name and code only). */
  recordOutcome(
    o: { tool: string; ok: boolean; code?: string; runId: string; runKind: string },
    taint: Taint,
  ): void;
  /** Something she wanted to do and could not (an unknown tool, an impossible request). */
  recordGap(
    g: { capability: string; detail: string; runId?: string },
    taint: Taint,
  ): Result<{ id: string; count: number }, AppError>;
  /** A question to a person (the owner); a pending one with the same question is returned, not repeated. */
  ask(
    input: { personId: PersonId; question: string; why: string; blocks?: string },
    taint: Taint,
  ): Result<{ id: string; existing: boolean }, AppError>;
  /** Her state through an audience. */
  selfNow(audience: Audience, nowMs: number): SelfNowView;
  /** What is going on with a person, through an audience. */
  personNow(personId: PersonId, audience: Audience, nowMs: number): PersonNowView;
  /**
   * The status of a module's capability node (`available`, `degraded`, `missing`), or
   * undefined when it has none yet. The mind store's `recordOutcome` is the only place
   * that degrades or recovers it; the registry reads it from here.
   */
  capabilityStatus(capabilityId: string): string | undefined;
  /** Create or update the capability node of a module (keyed by `capabilityId`). */
  putCapability(c: CapabilityNodeInput, taint: Taint): Result<{ nodeId: string }, AppError>;
  /**
   * Write the introduction episode of a capability ("You can now …"), linked to
   * its node; it surfaces once in her state and stays queryable.
   */
  introduce(
    i: { capabilityId: string; nodeId: string; version: string; text: string },
    taint: Taint,
  ): Result<{ episodeId: string }, AppError>;
}
