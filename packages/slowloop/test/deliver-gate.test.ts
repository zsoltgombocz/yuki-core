import { canSee, privateTo, type Audience, type MindNode } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  gateAction,
  keptToShare,
  mindActionSchema,
  onlyTitle,
  type GateContext,
  type LoopMind,
} from '../src/index.js';

const MORGAN = 'discord:1000000000000000001';
const TAYLOR = 'discord:222222222222222222';
const NOW = Date.parse('2027-01-01T12:00:00.000Z');

const work = (id: string, title: string, body: string, data: MindNode['data'] = {}): MindNode => ({
  id,
  type: 'deliverable',
  title,
  body,
  status: 'ready',
  score: null,
  data,
  visibility: privateTo(MORGAN),
  origin: 'own_thought',
  personId: MORGAN,
  runId: null,
  createdAt: '2027-01-01T11:00:00.000Z',
  updatedAt: '2027-01-01T11:00:00.000Z',
  lastTouchedAt: '2027-01-01T11:00:00.000Z',
});

const nodes: MindNode[] = [
  // Only a title: it names work that was never made.
  work(
    'empty1',
    'A small sketch about countdowns as a shared moment.',
    'A small sketch about countdowns as a shared moment.',
  ),
  work('empty2', 'the poem', ''),
  work('real1', 'the poem', 'roses lean on the fence / the fence forgives them'),
  work('link1', 'a playlist', 'a playlist', { url: 'https://example.com/list' }),
  // Kept to share: the sentence is the find itself.
  work('kept1', 'octopuses dream in colour', 'octopuses dream in colour', {
    from: 'legacy',
    why: 'Morgan loves octopuses',
    url: null,
  }),
];

/** Her pictures: one Morgan may see, one private to Taylor. */
const pictures: Record<string, { shows: string; visibility: Audience }> = {
  'media/2027-01-01-aaaaaaaaaaaa.png': {
    shows: 'a lamp-lit window at night',
    visibility: privateTo(MORGAN),
  },
  'media/2027-01-01-bbbbbbbbbbbb.png': {
    shows: 'a secret map',
    visibility: privateTo(TAYLOR),
  },
};

const mind: Pick<LoopMind, 'get' | 'personNow'> = {
  get: (id, a) => nodes.find((n) => n.id === id && canSee(n.visibility, a)),
  personNow: (_p, a) => ({
    commitments: [],
    deliverables: nodes.filter((n) => canSee(n.visibility, a)),
    situations: [],
    asks: [],
    facts: [],
    impression: null,
    edges: [],
    label: a,
  }),
};

const ctx = (over: Partial<GateContext> = {}): GateContext => ({
  nowMs: NOW,
  audience: privateTo(MORGAN),
  mind,
  ownerId: MORGAN,
  quietUntil: () => undefined,
  busyUntil: () => undefined,
  conversationUntil: () => undefined,
  outreachAllowed: () => true,
  budgetStopped: () => false,
  media: (path, audience) => {
    const p = pictures[path];
    return p && canSee(p.visibility, audience) ? { shows: p.shows } : undefined;
  },
  kinds: {},
  lastAccepted: () => undefined,
  wake: { minMinutes: 10, maxMinutes: 90 },
  ...over,
});

describe('handing over finished work', () => {
  it('refuses work that is only a title: nothing was made, so nothing is handed over', () => {
    for (const id of ['empty1', 'empty2'])
      expect(gateAction({ kind: 'deliver', personId: MORGAN, nodeIds: [id] }, ctx())).toMatchObject(
        { ok: false, code: 'no_content' },
      );
  });

  it('hands over real work, a link, and something kept to share', () => {
    for (const id of ['real1', 'link1', 'kept1'])
      expect(gateAction({ kind: 'deliver', personId: MORGAN, nodeIds: [id] }, ctx()).ok).toBe(true);
  });

  it('a picture she made for it is something to show: then it goes', () => {
    expect(
      gateAction(
        {
          kind: 'deliver',
          personId: MORGAN,
          nodeIds: ['empty1'],
          media: ['media/2027-01-01-aaaaaaaaaaaa.png'],
        },
        ctx(),
      ).ok,
    ).toBe(true);
  });

  it("never a picture that is not hers, or one made from someone else's private moment", () => {
    for (const path of ['media/2027-01-01-cccccccccccc.png', 'media/2027-01-01-bbbbbbbbbbbb.png'])
      expect(
        gateAction({ kind: 'deliver', personId: MORGAN, nodeIds: ['real1'], media: [path] }, ctx()),
      ).toMatchObject({ ok: false, code: 'unknown_media', detail: path });
    // Without a media lookup no picture can go at all.
    expect(
      gateAction(
        {
          kind: 'deliver',
          personId: MORGAN,
          nodeIds: ['real1'],
          media: ['media/2027-01-01-aaaaaaaaaaaa.png'],
        },
        (({ media: _media, ...rest }) => rest)(ctx()),
      ),
    ).toMatchObject({ ok: false, code: 'unknown_media' });
  });

  it('a path outside the media folder is not even a valid action', () => {
    for (const bad of ['../etc/passwd', 'media/../../x.png', '/srv/x.png', 'notes/a.png'])
      expect(
        mindActionSchema.safeParse({
          kind: 'deliver',
          personId: MORGAN,
          nodeIds: ['real1'],
          media: [bad],
        }).success,
      ).toBe(false);
  });

  it('a reach-out does not turn into handing over a title', () => {
    const only = [nodes[0], nodes[1]].filter((n): n is MindNode => n !== undefined);
    const v = gateAction(
      { kind: 'reach_out', personId: MORGAN, reason: 'say hi' },
      ctx({
        mind: {
          ...mind,
          personNow: (_p, a) => ({ ...mind.personNow(MORGAN, a, NOW), deliverables: only }),
        },
      }),
    );
    expect(v).toMatchObject({ ok: true, action: { kind: 'reach_out' } });
  });

  it('tells a kept find from work, and a title from work', () => {
    const [empty1, , real1, link1, kept1] = nodes;
    if (!empty1 || !real1 || !link1 || !kept1) throw new Error('fixtures');
    expect(keptToShare(kept1)).toBe(true);
    expect(keptToShare(real1)).toBe(false);
    expect(onlyTitle(empty1)).toBe(true);
    expect(onlyTitle(real1)).toBe(false);
    expect(onlyTitle(link1)).toBe(false);
    expect(onlyTitle(kept1)).toBe(false);
  });
});
