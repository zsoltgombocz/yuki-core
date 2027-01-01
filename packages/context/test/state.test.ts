import { describe, expect, it } from 'vitest';
import { PUBLIC, privateTo, type MindStore } from '@yuki/memory';
import {
  assembleWorkingSet,
  digestTime,
  estimateTokens,
  laneAllowed,
  renderState,
  type MindNodeView,
  type MindStateSource,
} from '../src/index.js';
import { node, stubMind } from './mind-stub.js';
import { MORGAN, TAYLOR, TZ } from './fixtures.js';

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const forMorgan = privateTo(MORGAN.id);
const owedToMorgan = [{ personId: MORGAN.id, role: 'owed_to' as const }];
const aboutMorgan = [{ personId: MORGAN.id, role: 'about' as const }];
const emptySelf = {
  focus: [],
  results: [],
  gaps: [],
  capabilities: [],
  introductions: [],
  label: PUBLIC,
};

function chat(
  nodes: MindNodeView[],
  now: string,
  extra: Partial<Parameters<typeof stubMind>[0]> = {},
) {
  return assembleWorkingSet(
    { mind: stubMind({ nodes, ...extra }), tz: TZ },
    {
      purpose: 'chat',
      audience: forMorgan,
      speaker: MORGAN,
      lane: 'discord:dm:1000000000000000001',
      now: new Date(now),
      focus: 'hi',
    },
  ).state;
}

describe('time digest', () => {
  it('gives a relative span and the local clock, never ISO', () => {
    const now = Date.parse('2026-12-26T17:00:00Z'); // 18:00 in Budapest
    expect(digestTime('2026-12-26T05:00:00Z', now, TZ)).toBe('12 h ago (06:00 today)');
    expect(digestTime('2026-12-26T19:53:00Z', now, TZ)).toBe('in 2 h 53 min (20:53 today)');
    expect(digestTime('2026-12-27T08:00:00Z', now, TZ)).toBe('in 15 h (09:00 tomorrow)');
    expect(digestTime('2026-12-22T08:00:00Z', now, TZ)).toBe('4 days ago (Tuesday 09:00)');
  });
});

describe('State block', () => {
  it('X list: finished work not yet given shows with its content, under exactly one commitment', () => {
    const now = '2026-12-26T17:00:00Z';
    const nodes = [
      node({
        id: 'c1',
        type: 'commitment',
        title: 'make a list of X username ideas',
        status: 'fulfilled',
        visibility: forMorgan,
        people: owedToMorgan,
        createdAt: '2026-12-25T20:00:00Z',
        updatedAt: '2026-12-26T05:00:00Z',
      }),
      // The same promise said again later: folded into the first.
      node({
        id: 'c2',
        type: 'commitment',
        title: 'Make a list of X username ideas!',
        status: 'open',
        visibility: forMorgan,
        people: owedToMorgan,
        createdAt: '2026-12-25T21:00:00Z',
        updatedAt: '2026-12-25T21:00:00Z',
      }),
      node({
        id: 'd1',
        type: 'deliverable',
        title: 'X username ideas',
        body: '1. yuki\n2. yuki_ct2\n3. lazygoddess',
        status: 'ready',
        visibility: forMorgan,
        people: owedToMorgan,
        createdAt: '2026-12-26T05:00:00Z',
        data: { commitmentId: 'c1' },
      }),
    ];
    const s = chat(nodes, now);
    expect(s.text).toContain('done 12 h ago (06:00 today), not yet given');
    expect(s.text).toContain('yuki_ct2');
    expect(s.text).toContain('lazygoddess');
    expect(s.text.match(/you promised:/g)).toHaveLength(1);
    // The deliverable is not listed a second time on its own.
    expect(s.text).not.toContain('ready for them');
    expect(s.items.filter((i) => i.section === 'with_you').map((i) => i.id)).toEqual(['c1']);
    expect(s.label).toEqual(forMorgan);
    expect(s.text).not.toMatch(ISO);
  });

  it('what she handed over lately says how: as text only, or with pictures', () => {
    const now = '2027-01-01T12:00:00Z';
    const given = (id: string, title: string, pictures?: number) =>
      node({
        id,
        type: 'deliverable',
        title,
        body: title,
        status: 'delivered',
        visibility: forMorgan,
        people: owedToMorgan,
        createdAt: '2027-01-01T10:00:00Z',
        deliveredAt: '2027-01-01T11:00:00Z',
        ...(pictures !== undefined ? { data: { pictures } } : {}),
      });
    const s = chat(
      [given('d1', 'a sketch about countdowns'), given('d2', 'the lamp picture', 1)],
      now,
    );
    expect(s.text).toContain(
      'you handed over 1 h ago (12:00 today), as text only (no picture or file went with it): a sketch about countdowns',
    );
    expect(s.text).toContain(
      'you handed over 1 h ago (12:00 today), with 1 picture: the lamp picture',
    );
  });

  it('bread: a situation whose time has passed already happened, it is not pending', () => {
    const now = '2026-12-25T13:39:00Z'; // 14:39
    const nodes = [
      node({
        id: 's1',
        type: 'situation',
        title: 'baking banana bread to bring to the family',
        status: 'upcoming',
        visibility: forMorgan,
        people: aboutMorgan,
        data: { validFrom: '2026-12-25T06:00:00Z' },
        endsAt: '2026-12-25T07:30:00Z',
      }),
      node({
        id: 's2',
        type: 'situation',
        title: 'at a family gathering with his parents',
        status: 'ongoing',
        visibility: forMorgan,
        people: aboutMorgan,
        data: { validFrom: '2026-12-25T12:00:00Z' },
        endsAt: '2026-12-25T19:00:00Z',
      }),
    ];
    const s = chat(nodes, now);
    expect(s.text).toContain(
      'already happened: baking banana bread to bring to the family (ended 6 h 9 min ago (08:30 today))',
    );
    expect(s.text).not.toMatch(/upcoming: baking/);
    expect(s.text).not.toMatch(/going on now: baking/);
    expect(s.text).toContain(
      'going on now: at a family gathering with his parents (until 20:00 today',
    );
  });

  it('error page: a superseded situation is hidden', () => {
    const now = '2026-12-26T12:00:00Z';
    const nodes = [
      node({
        id: 's3',
        type: 'situation',
        title: 'the site shows a 500 error page',
        status: 'ongoing',
        visibility: forMorgan,
        people: aboutMorgan,
        createdAt: '2026-12-26T09:00:00Z',
      }),
      node({
        id: 's4',
        type: 'situation',
        title: 'the error page is fixed, the site is back',
        status: 'ongoing',
        visibility: forMorgan,
        people: aboutMorgan,
        createdAt: '2026-12-26T10:00:00Z',
      }),
    ];
    const s = chat(nodes, now, { edges: [{ fromId: 's4', toId: 's3', kind: 'supersedes' }] });
    expect(s.text).toContain('the error page is fixed');
    expect(s.text).not.toContain('500 error page');
    expect(s.items.map((i) => i.id)).not.toContain('s3');
  });

  it('a deadline shows exactly once, relative with the local clock', () => {
    const now = '2026-12-26T17:00:00Z';
    const nodes = [
      node({
        id: 'c3',
        type: 'commitment',
        title: 'send the escape room story summary',
        status: 'in_progress',
        visibility: forMorgan,
        people: owedToMorgan,
        dueAt: '2026-12-26T19:53:00Z',
        data: { dueAt: '2026-12-28T20:49:00Z', note: 'not before 21:00' },
      }),
    ];
    const s = chat(nodes, now);
    expect(s.text.match(/[Dd]ue /g)).toHaveLength(1);
    expect(s.text).toContain('Due in 2 h 53 min (20:53 today)');
    expect(s.text).not.toMatch(ISO);
    expect(s.text).not.toContain('12-28');
  });

  it('stays within its budget and records what it left out', () => {
    const now = '2026-12-26T17:00:00Z';
    const nodes = Array.from({ length: 60 }, (_, i) =>
      node({
        id: `c${String(i)}`,
        type: 'commitment',
        title: `promise number ${String(i)} about something rather long and specific to keep`,
        status: 'open',
        visibility: forMorgan,
        people: owedToMorgan,
      }),
    );
    const s = chat(nodes, now);
    expect(s.tokens).toBeLessThanOrEqual(1200);
    expect(estimateTokens(s.text)).toBe(s.tokens);
    expect(s.leftOut.length).toBeGreaterThan(0);
    expect(s.items.length + s.leftOut.length).toBe(60);
  });

  it('since you last talked: events after the last contact, newest first, digested', () => {
    const now = Date.parse('2026-12-26T17:00:00Z');
    const s = renderState({
      self: emptySelf,
      since: [
        {
          ts: '2026-12-26T10:00:00Z',
          nodeId: 'r1',
          nodeType: 'result',
          title: 'tardigrade tun state',
          type: 'created',
          summary: 'it is a pause with repair afterwards',
        },
        {
          ts: '2026-12-26T08:00:00Z',
          nodeId: 'r0',
          nodeType: 'result',
          title: 'before the last talk',
          type: 'created',
          summary: '',
        },
      ],
      nowMs: now,
      tz: TZ,
      lastContactMs: Date.parse('2026-12-26T09:00:00Z'),
      budgetTokens: 1200,
    });
    expect(s.text).toContain('Since you last talked (8 h ago (10:00 today)):');
    expect(s.text).toContain('7 h ago (11:00 today): tardigrade tun state');
    expect(s.text).not.toContain('before the last talk');
  });

  it('abilities: what she cannot do in this lane goes to her background self', () => {
    const cap = (
      id: string,
      name: string,
      data: Record<string, unknown> = {},
      status = 'available',
    ) => node({ id, type: 'capability', title: name, status, data });
    const s = renderState({
      self: {
        ...emptySelf,
        capabilities: [
          cap('k1', 'notes'),
          cap('k2', 'shell', { lanes: { deny: ['discord:ch:'] } }),
          cap('k3', 'image drawing', { lastError: 'rate_limited' }, 'degraded'),
        ],
      },
      since: [],
      nowMs: Date.parse('2026-12-26T17:00:00Z'),
      tz: TZ,
      lane: 'discord:ch:555555555555',
      budgetTokens: 1200,
    });
    expect(s.text).toContain('you can here: notes.');
    expect(s.text).toContain('not here: shell. Hand it to your background self');
    expect(s.text).toContain('unreliable lately: image drawing (last error: rate_limited)');
    expect(laneAllowed('discord:dm:1', { allow: ['discord:dm:*'] })).toBe(true);
    expect(laneAllowed('web:talk:1', { allow: ['discord:dm:*'] })).toBe(false);
  });
});

describe('State: what went wrong last time', () => {
  const missedState = (audience: typeof PUBLIC) =>
    renderState({
      self: emptySelf,
      since: [],
      nowMs: Date.parse('2026-12-26T17:00:00Z'),
      tz: TZ,
      budgetTokens: 1200,
      audience,
      missed: { text: 'a tool you tried did not work (web_fetch)', visibility: forMorgan },
    });

  it('shows one line under You, first', () => {
    const s = missedState(forMorgan);
    expect(s.text).toContain('You:\n- last time here: a tool you tried did not work (web_fetch)');
    expect(s.items).toContainEqual(expect.objectContaining({ id: 'missed:last', section: 'me' }));
    expect(s.label).toEqual(forMorgan);
  });

  it('never reaches an audience that may not see its label', () => {
    const s = missedState(PUBLIC);
    expect(s.text).not.toContain('last time here');
  });
});

describe('State visibility', () => {
  const nodes: MindNodeView[] = [
    // Morgan told her something private about Taylor.
    node({
      id: 'secret',
      type: 'situation',
      title: 'Morgan plans a surprise party for Taylor',
      status: 'ongoing',
      visibility: forMorgan,
      people: [{ personId: TAYLOR.id, role: 'about' }],
    }),
    node({
      id: 'taylor-own',
      type: 'commitment',
      title: 'recommend Taylor a sci-fi book',
      status: 'open',
      visibility: privateTo(TAYLOR.id),
      people: [{ personId: TAYLOR.id, role: 'owed_to' }],
    }),
    node({
      id: 'pub',
      type: 'situation',
      title: 'Taylor streams tonight',
      status: 'ongoing',
      visibility: PUBLIC,
      people: [{ personId: TAYLOR.id, role: 'about' }],
    }),
    node({
      id: 'res-private',
      type: 'result',
      title: 'Morgan private research',
      visibility: forMorgan,
    }),
    node({ id: 'res-public', type: 'result', title: 'exomoons are hard to confirm' }),
  ];
  const events = [
    {
      ts: '2026-12-26T16:00:00Z',
      nodeId: 'secret',
      nodeType: 'situation' as const,
      title: 'surprise party planning',
      type: 'created',
      summary: 'Morgan booked the venue',
      visibility: forMorgan,
    },
  ];

  const stateFor = (audience: typeof PUBLIC, lane: string) =>
    assembleWorkingSet(
      { mind: stubMind({ nodes, events, mode: 'leaky' }), tz: TZ },
      {
        purpose: 'chat',
        audience,
        speaker: TAYLOR,
        lane,
        now: new Date('2026-12-26T17:00:00Z'),
        focus: 'hey',
      },
    ).state;

  it("the State for Taylor never holds Morgan's private nodes, even from a leaky store", () => {
    const s = stateFor(privateTo(TAYLOR.id), 'discord:dm:222222222222222222');
    expect(s.text).not.toContain('surprise');
    expect(s.text).not.toContain('Morgan private research');
    expect(s.text).toContain('recommend Taylor a sci-fi book');
    expect(s.items.map((i) => i.id)).not.toContain('secret');
    expect(s.label).toEqual(privateTo(TAYLOR.id));
  });

  it('a public lane State has only public items', () => {
    const s = stateFor(PUBLIC, 'discord:ch:555555555555');
    expect(s.text).toContain('Taylor streams tonight');
    expect(s.text).toContain('exomoons');
    expect(s.text).not.toContain('sci-fi');
    expect(s.text).not.toContain('surprise');
    expect(s.text).not.toContain('Morgan private research');
    expect(s.label).toEqual(PUBLIC);
  });
});

describe('mind store contract', () => {
  it('the real mind store can be handed to the assembler unchanged', () => {
    // A type-level check: compiles only while MindStore satisfies what the assembler reads.
    const asSource = (store: MindStore): MindStateSource => store;
    expect(typeof asSource).toBe('function');
  });
});
