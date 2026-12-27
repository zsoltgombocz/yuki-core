import { canSee, privateTo, PUBLIC, type Audience, type MindNode } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { gateAction, reachOutRequest, type GateContext, type LoopMind } from '../src/index.js';

const OWNER = 'discord:1000000000000000001';
const TAYLOR = 'discord:222222222222222222';
const NOW = Date.parse('2026-12-11T13:00:00.000Z');

const node = (id: string, title: string, visibility: Audience): MindNode => ({
  id,
  type: 'situation',
  title,
  body: '',
  status: 'ongoing',
  score: null,
  data: {},
  visibility,
  origin: 'conversation',
  personId: null,
  runId: null,
  createdAt: '2026-12-11T12:00:00.000Z',
  updatedAt: '2026-12-11T12:00:00.000Z',
  lastTouchedAt: '2026-12-11T12:00:00.000Z',
});

const nodes = [
  node('own1', 'OWNER-SECRET-CANARY surgery on Friday', privateTo(OWNER)),
  node('pub1', 'the new album is out', PUBLIC),
  node('tay1', 'Taylor moves house', privateTo(TAYLOR)),
];
const mind: Pick<LoopMind, 'get' | 'personNow'> = {
  get: (id, a) => nodes.find((n) => n.id === id && canSee(n.visibility, a)),
  personNow: (_p, a) => ({
    commitments: [],
    deliverables: [],
    situations: [],
    asks: [],
    facts: [],
    impression: null,
    edges: [],
    label: a,
  }),
};

const ctx = (audience: Audience): GateContext => ({
  nowMs: NOW,
  audience,
  mind,
  ownerId: OWNER,
  quietUntil: () => undefined,
  busyUntil: () => undefined,
  conversationUntil: () => undefined,
  outreachAllowed: () => true,
  budgetStopped: () => false,
  kinds: {},
  lastAccepted: () => undefined,
  wake: { minMinutes: 10, maxMinutes: 90 },
});

describe('reach-out across compartments', () => {
  it("a step in the owner's private compartment cannot write to someone else", () => {
    const v = gateAction(
      { kind: 'reach_out', personId: TAYLOR, reason: 'tell them about OWNER-SECRET-CANARY' },
      ctx(privateTo(OWNER)),
    );
    expect(v).toMatchObject({ ok: false, code: 'wrong_compartment' });
  });

  it('a public step or the person’s own compartment may reach them', () => {
    expect(gateAction({ kind: 'reach_out', personId: TAYLOR, reason: 'hi' }, ctx(PUBLIC)).ok).toBe(
      true,
    );
    expect(
      gateAction({ kind: 'reach_out', personId: TAYLOR, reason: 'hi' }, ctx(privateTo(TAYLOR))).ok,
    ).toBe(true);
    expect(
      gateAction(
        { kind: 'reach_out', personId: TAYLOR, reason: 'hi' },
        ctx(privateTo(OWNER, TAYLOR)),
      ).ok,
    ).toBe(true);
  });

  it('naming a node the recipient may not see is refused', () => {
    const v = gateAction(
      { kind: 'reach_out', personId: TAYLOR, reason: 'x', about: ['own1'] },
      ctx(privateTo(OWNER, TAYLOR)),
    );
    expect(v).toMatchObject({ ok: false, code: 'unknown_node', detail: 'own1' });
  });

  it("the request carries a code-written reason, never the model's text, and the joined label", () => {
    const r = reachOutRequest(
      {
        kind: 'reach_out',
        personId: TAYLOR,
        reason: 'OWNER-SECRET-CANARY: ask about it',
        about: ['pub1', 'own1', 'tay1'],
      },
      privateTo(OWNER, TAYLOR),
      mind,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.reason).not.toContain('OWNER-SECRET-CANARY');
    expect(r.value.reason).toContain('the new album is out');
    expect(r.value.nodeIds).toEqual(['pub1']);
    expect(r.value.label).toEqual(privateTo(TAYLOR));
  });

  it('refuses a request from a compartment that cannot reach the person', () => {
    const r = reachOutRequest(
      { kind: 'reach_out', personId: TAYLOR, reason: 'x' },
      privateTo(OWNER),
      mind,
    );
    expect(r).toEqual({ ok: false, error: 'wrong_compartment' });
  });
});
