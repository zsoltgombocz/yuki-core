import type { Visibility } from '@yuki/events';
import { canSee, type Audience } from '@yuki/memory';
import type {
  MindEdgeView,
  MindEventItem,
  MindNodeView,
  MindStateSource,
  PersonNowView,
  SelfNowView,
} from '../src/index.js';

/** A test node with defaults. */
export function node(
  p: Partial<MindNodeView> & Pick<MindNodeView, 'id' | 'type' | 'title'>,
): MindNodeView {
  return {
    score: null,
    origin: 'own_thought',
    personId: null,
    runId: null,
    lastTouchedAt: '2026-12-25T05:00:00.000Z',
    activatedAt: null,
    groundId: null,
    legacyRef: null,
    body: '',
    status: 'open',
    phase: 'active',
    data: {},
    visibility: { kind: 'public' },
    createdAt: '2026-12-25T05:00:00.000Z',
    updatedAt: '2026-12-25T05:00:00.000Z',
    dueAt: null,
    endsAt: null,
    deliveredAt: null,
    activation: 0.5,
    people: [],
    ...p,
  };
}

/** The test world a stub store serves. */
export type StubWorld = {
  nodes: MindNodeView[];
  edges?: MindEdgeView[];
  events?: MindEventItem[];
  /**
   * `honest`: filter by audience like the real store; `leaky`: return
   * everything, so the assembler's own check is what is tested.
   */
  mode?: 'honest' | 'leaky';
};

/**
 * A minimal in-memory stand-in for the mind store's read side (tests only;
 * the real store lives in `@yuki/memory`).
 */
export function stubMind(world: StubWorld): MindStateSource & {
  calls: { personNow: number };
} {
  const calls = { personNow: 0 };
  const see = (v: Visibility | undefined, a: Audience): boolean =>
    world.mode === 'leaky' || v === undefined || canSee(v, a);
  const of = (type: MindNodeView['type'], a: Audience, personId?: string): MindNodeView[] =>
    world.nodes.filter(
      (n) =>
        n.type === type &&
        see(n.visibility, a) &&
        (personId === undefined || (n.people ?? []).some((p) => p.personId === personId)),
    );
  return {
    calls,
    personNow(personId, audience): PersonNowView {
      calls.personNow++;
      return {
        commitments: of('commitment', audience, personId),
        deliverables: of('deliverable', audience, personId),
        situations: of('situation', audience, personId),
        asks: of('ask', audience, personId),
        facts: of('fact', audience, personId),
        impression: of('impression', audience, personId)[0] ?? null,
        label: audience,
        edges: world.edges ?? [],
      };
    },
    selfNow(audience): SelfNowView {
      const self = (t: MindNodeView['type']) =>
        of(t, audience).filter((n) => (n.people ?? []).length === 0);
      return {
        focus: [...self('curiosity'), ...self('project')],
        results: self('result'),
        gaps: self('gap'),
        capabilities: self('capability'),
        introductions: [],
        label: audience,
      };
    },
    since(audience, sinceMs) {
      return (world.events ?? []).filter(
        (e) => Date.parse(e.ts) > sinceMs && see(e.visibility, audience),
      );
    },
  };
}
