import type { PersonId } from '@yuki/kernel';
import { canSee, type Audience } from '@yuki/memory';
import type { MindNodeView, MindStateSource, WorkingSetView } from './mind-port.js';
import { renderState, type RenderStateInput, type StateBlock, type StateWeights } from './state.js';
import type { TokenEstimator } from './tokens.js';

/** What a model call is for; it only changes weights and caps, never the path. */
export type AssemblyPurpose = 'chat' | 'outreach' | 'research' | 'reflection' | 'nightly';

/** Weights and caps of one purpose. */
export type PurposeProfile = {
  /** Token budget of the State block. */
  stateTokens: number;
  /** Working-set size asked from the store. */
  k: number;
  /** How far back "since" reaches when there was no contact (or no person). */
  sinceFallbackMs: number;
  weights: StateWeights;
};

const H = 3_600_000;

/** The profile of each purpose. Chat and outreach face a person; the rest face her own work. */
export const PURPOSE_PROFILES: Readonly<Record<AssemblyPurpose, PurposeProfile>> = {
  chat: {
    stateTokens: 1200,
    k: 12,
    sinceFallbackMs: 24 * H,
    weights: { with_you: 1, since: 0.9, me: 0.7, abilities: 0.6 },
  },
  outreach: {
    stateTokens: 1200,
    k: 12,
    sinceFallbackMs: 24 * H,
    weights: { with_you: 1.2, since: 1, me: 0.8, abilities: 0.4 },
  },
  research: {
    stateTokens: 1000,
    k: 10,
    sinceFallbackMs: 24 * H,
    weights: { with_you: 0.5, since: 0.6, me: 1.2, abilities: 1 },
  },
  reflection: {
    stateTokens: 1200,
    k: 14,
    sinceFallbackMs: 24 * H,
    weights: { with_you: 0.8, since: 1.1, me: 1.1, abilities: 0.5 },
  },
  nightly: {
    stateTokens: 2400,
    k: 24,
    sinceFallbackMs: 24 * H,
    weights: { with_you: 1, since: 1.2, me: 1, abilities: 0.3 },
  },
};

/** One assembly request: the same shape for every purpose. */
export type AssembleRequest = {
  purpose: AssemblyPurpose;
  /** Who will see the output; every item is read and re-checked through it. */
  audience: Audience;
  /** The person this is with or about (the speaker, the outreach target). */
  speaker?: { id: PersonId; name: string };
  lane?: string;
  now: Date;
  /** The rolling focus: the last turns and the open commitment titles, as text. */
  focus: string;
  /** When she last talked with the speaker; absent: the purpose's fallback window. */
  lastContactMs?: number;
  /** Override the purpose's State budget (e.g. a model clamp). */
  stateTokens?: number;
  /** What went wrong in her last turn here, for one line of the State (see `renderState`). */
  missed?: RenderStateInput['missed'];
};

/** What the assembler produced. */
export type AssembledWorkingSet = {
  purpose: AssemblyPurpose;
  state: StateBlock;
  /** Her impression of the person (who they are to her), checked against the audience. */
  impression?: MindNodeView;
  /** The store's ranked working set, when the store offers one. */
  workingSet?: WorkingSetView;
};

/** Dependencies of {@link assembleWorkingSet}. */
export type AssemblerDeps = {
  mind: MindStateSource;
  tz: string;
  estimator?: TokenEstimator;
};

/**
 * Assemble the working set and its State block for one model call. Chat,
 * outreach, research, reflection and nightly all come through here; the
 * purpose only picks weights and caps. Gather by structure (the person's
 * commitments, work, asks and situations; what happened since the last
 * contact; her focus, results, gaps and capabilities), rank by the store's
 * relevance to the focus, then reconcile and digest time in {@link renderState}.
 */
export function assembleWorkingSet(deps: AssemblerDeps, req: AssembleRequest): AssembledWorkingSet {
  const profile = PURPOSE_PROFILES[req.purpose];
  const nowMs = req.now.getTime();
  const person = req.speaker ? deps.mind.personNow(req.speaker.id, req.audience, nowMs) : undefined;
  const self = deps.mind.selfNow(req.audience, nowMs);
  const sinceMs = req.lastContactMs ?? nowMs - profile.sinceFallbackMs;
  const since = deps.mind.since(req.audience, sinceMs, req.speaker?.id);
  const workingSet = deps.mind.workingSet?.(
    {
      text: req.focus,
      ...(req.speaker ? { personId: req.speaker.id } : {}),
      ...(req.lane !== undefined ? { lane: req.lane } : {}),
    },
    req.audience,
    profile.k,
    nowMs,
  );
  const relevance = new Map<string, number>();
  if (workingSet) {
    const top = Math.max(...workingSet.items.map((i) => i.score), Number.EPSILON);
    for (const i of workingSet.items) relevance.set(i.node.id, Math.max(0, i.score) / top);
  }
  const state = renderState({
    ...(person ? { person } : {}),
    ...(req.speaker ? { personName: req.speaker.name } : {}),
    self,
    since,
    nowMs,
    tz: deps.tz,
    ...(req.lastContactMs !== undefined ? { lastContactMs: req.lastContactMs } : {}),
    budgetTokens: req.stateTokens ?? profile.stateTokens,
    audience: req.audience,
    ...(req.lane !== undefined ? { lane: req.lane } : {}),
    relevance,
    ...(req.missed ? { missed: req.missed } : {}),
    weights: profile.weights,
    ...(deps.estimator ? { estimator: deps.estimator } : {}),
  });
  const impression =
    person?.impression && canSee(person.impression.visibility, req.audience)
      ? person.impression
      : undefined;
  return {
    purpose: req.purpose,
    state,
    ...(impression ? { impression } : {}),
    ...(workingSet ? { workingSet } : {}),
  };
}
