import { createFakeClock, createIdGenerator, createNullLogger, unwrap } from '@yuki/kernel';
import {
  createMemoryRepository,
  createMergeProposalRepository,
  createTaint,
  migrate,
  openDatabase,
  privateTo,
  PUBLIC,
  type Audience,
} from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import {
  applyMergeProposal,
  createNightly,
  createWeekly,
  type BackgroundRun,
  type Compartment,
  type NightlyNotice,
  type SessionMaterial,
  type WeeklyNotice,
} from '../src/index.js';

const OWNER = 'discord:1';
const COMPARTMENTS: Compartment[] = [
  { audience: PUBLIC },
  { audience: privateTo(OWNER), person: { id: OWNER, name: 'Morgan' } },
];

describe('nightly reflection', () => {
  it('episodes from segment summaries and verbatim messages; one run per compartment; private ones only count', async () => {
    const runs: Parameters<BackgroundRun>[0][] = [];
    const episodes: { session: string; content: string; audience: Audience }[] = [];
    const reflections: string[] = [];
    const notices: NightlyNotice[] = [];
    const sessions: SessionMaterial[] = [
      {
        sessionId: 'S1',
        channelLabel: 'discord DM with Morgan',
        visibility: privateTo(OWNER),
        parts: [
          { kind: 'summary', text: 'Topics: the CRM release' },
          { kind: 'verbatim', text: 'Morgan: my secret word is greenbanana42' },
        ],
      },
      { sessionId: 'S2', channelLabel: 'discord general', visibility: PUBLIC, parts: [] },
    ];
    const closed: string[] = [];
    const n = createNightly({
      compartments: () => COMPARTMENTS,
      sessionsToClose: () => sessions,
      writeEpisode: (s, content) => {
        episodes.push({ session: s.sessionId, content, audience: s.visibility });
        return 'E1';
      },
      closeSession: (id) => closed.push(id),
      run: (input) => {
        runs.push(input);
        const reply =
          input.job === 'nightly_episode'
            ? 'They talked about the CRM release.'
            : input.job === 'nightly_reflection'
              ? 'Quiet day, good reading.'
              : 'done';
        return Promise.resolve({
          runId: `R${String(runs.length)}`,
          outcome: 'replied',
          reply,
          toolCalls: [],
          taint: input.audience.kind === 'public' ? PUBLIC : privateTo(OWNER),
        });
      },
      dayMaterial: (c) =>
        c.person === undefined
          ? {
              people: [
                {
                  conversation: 'discord general',
                  lines: ['10:02-10:20 Anna showed her pixel art'],
                },
              ],
              own: ['today: 10:13 roam hour read a JWST article [web_fetch]'],
              elsewhere: { conversations: 1, people: 1 },
            }
          : {
              people: [
                { conversation: 'discord DM', lines: ['They talked about the CRM release.'] },
              ],
              own: [],
              promises: [{ id: 'P7', content: 'read the CRM release notes' }],
              pages: [
                {
                  person: { id: OWNER, name: 'Morgan' },
                  current: 'Who they are to me: my friend who ships CRMs.',
                },
              ],
            },
      postReflection: (text) => reflections.push(text),
      notify: (x) => notices.push(x),
      logger: createNullLogger(),
    });
    expect(await n.run()).toBe('ok');
    const episodeRun = runs.find((r) => r.job === 'nightly_episode');
    expect(episodeRun?.instruction).toContain('[segment summary]\nTopics: the CRM release');
    expect(episodeRun?.instruction).toContain('[messages]\nMorgan: my secret word');
    expect(episodeRun?.audience).toEqual(privateTo(OWNER));
    expect(episodes).toEqual([
      { session: 'S1', content: 'They talked about the CRM release.', audience: privateTo(OWNER) },
    ]);
    expect(closed).toEqual(['S2']);
    expect(runs.filter((r) => r.job === 'nightly').map((r) => r.audience)).toEqual([
      PUBLIC,
      privateTo(OWNER),
    ]);
    const reflection = runs.find((r) => r.job === 'nightly_reflection');
    expect(reflection).toMatchObject({ audience: PUBLIC, role: 'chat', noTools: true });
    expect(reflection?.instruction).toContain('read a JWST article');
    // People first, then her own day.
    expect(reflection?.instruction).toContain('Start with the people you talked with');
    const refText = reflection?.instruction ?? '';
    expect(refText.indexOf('Anna showed her pixel art')).toBeGreaterThan(-1);
    expect(refText.indexOf('Anna showed')).toBeLessThan(refText.indexOf('JWST'));
    const ownerRun = runs.find((r) => r.job === 'nightly' && r.audience.kind === 'private');
    expect(ownerRun?.instruction).toContain('People first, then yourself.');
    expect(ownerRun?.instruction).toContain('## discord DM\nThey talked about the CRM release.');
    expect(ownerRun?.instruction).not.toContain('own_day'); // nothing of her own in that compartment
    expect(reflection?.instruction).not.toContain('CRM'); // private material never reaches it
    expect(reflections).toEqual(['Quiet day, good reading.']);
    // Live day 3: promises with their ids where they live, and promise_done only there.
    expect(ownerRun?.instruction).toContain('- [P7] read the CRM release notes');
    expect(ownerRun?.instruction).toContain('promise_done and its id in brackets');
    // Her page about the person she talked with here, and the step to update it.
    expect(ownerRun?.instruction).toContain(
      '## Morgan\nWho they are to me: my friend who ships CRMs.',
    );
    expect(ownerRun?.instruction).toContain('person_page_update');
    const publicRun = runs.find((r) => r.job === 'nightly' && r.audience.kind === 'public');
    expect(publicRun?.instruction).not.toContain('promise_done');
    expect(publicRun?.instruction).not.toContain('person_page_update');
    // The public side knows a private conversation happened (a count), never what or with whom.
    for (const t of [publicRun?.instruction ?? '', refText]) {
      expect(t).toContain('You also had 1 private conversation in DMs with 1 person');
      expect(t).toContain('Never say you had no conversations');
      expect(t).not.toContain('P7');
    }
    expect(notices).toEqual([
      {
        type: 'nightly',
        compartments: 2,
        closed: 2,
        episodes: 1,
        failed: 0,
        quiet: 0,
        reflection: 'written',
      },
    ]);
    expect(JSON.stringify(notices)).not.toContain('greenbanana42');
  });
});

describe('a day with no material (owner, after the first live nightly)', () => {
  it('writes no reflection prose and runs no compartment: only the counts line says so', async () => {
    const runs: Parameters<BackgroundRun>[0][] = [];
    const reflections: string[] = [];
    const notices: NightlyNotice[] = [];
    const n = createNightly({
      compartments: () => COMPARTMENTS,
      sessionsToClose: () => [],
      writeEpisode: () => 'E1',
      closeSession: () => undefined,
      run: (input) => {
        runs.push(input);
        return Promise.resolve({
          runId: 'R1',
          outcome: 'replied',
          reply: 'A day of curiosity and quiet observations, like most weekends.',
          toolCalls: [],
          taint: PUBLIC,
        });
      },
      dayMaterial: () => ({ people: [], own: [] }),
      postReflection: (text) => reflections.push(text),
      notify: (x) => notices.push(x),
      logger: createNullLogger(),
    });
    expect(await n.run()).toBe('ok');
    expect(runs).toEqual([]); // no model call at all
    expect(reflections).toEqual([]);
    expect(notices).toEqual([
      {
        type: 'nightly',
        compartments: 2,
        closed: 0,
        episodes: 0,
        failed: 0,
        quiet: 2,
        reflection: 'skipped',
      },
    ]);
  });
});

describe('weekly consolidation', () => {
  it('merges duplicates, archives stale threads, rolls old recent_days; every change revertible; ids in the activity log', async () => {
    const clock = createFakeClock('2026-11-01T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const memories = createMemoryRepository(db, { clock, ids: createIdGenerator({ clock }) });
    const priv = privateTo(OWNER);
    const t = createTaint(priv);
    const w = (input: Parameters<typeof memories.write>[0]) => unwrap(memories.write(input, t)).id;
    const stale = w({
      kind: 'thread',
      content: 'asking about the move to a new flat',
      personId: OWNER,
    });
    clock.set('2026-12-10T10:00:00Z');
    const f1 = w({
      kind: 'person_fact',
      content: 'Works as a lead developer.\nStarts work at 7:30.',
      personId: OWNER,
    });
    const f2 = w({
      kind: 'person_fact',
      content: 'Works as a lead developer!\nStarts work at 7:30.\nLikes GTA VI.',
      personId: OWNER,
    });
    const other = w({
      kind: 'person_fact',
      content: 'Has a sister called Mia who moves to Vienna.',
      personId: OWNER,
    });
    const day = w({ kind: 'journal', section: 'recent_days', content: 'Long talk about voices.' });
    clock.set('2026-12-14T10:00:00Z');
    const fresh = w({ kind: 'journal', section: 'recent_days', content: 'Today was quiet.' });
    const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
    const before = memories
      .list(priv)
      .map((m) => ({ id: m.id, content: m.content, status: m.status }))
      .sort(byId);

    const notices: WeeklyNotice[] = [];
    const weekly = createWeekly({
      memories,
      mergeMode: 'apply',
      compartments: () => COMPARTMENTS,
      clock,
      logger: createNullLogger(),
      notify: (n) => notices.push(n),
    });
    await weekly.run();

    const target = memories.get(f1, priv);
    expect(target?.content.split('\n')).toEqual([
      'Works as a lead developer.',
      'Starts work at 7:30.',
      'Likes GTA VI.',
    ]);
    expect(memories.get(f2, priv)).toMatchObject({ status: 'archived', mergedInto: f1 });
    expect(memories.get(other, priv)?.status).toBe('open');
    expect(memories.get(stale, priv)?.status).toBe('archived');
    expect(memories.get(day, priv)?.status).toBe('archived');
    expect(memories.get(fresh, priv)?.status).toBe('open');
    const episode = memories.list(priv, { kinds: ['episode'] })[0];
    expect(episode?.content).toContain('Long talk about voices.');
    const n = notices[0];
    expect(n).toMatchObject({ type: 'weekly', merged: 1, archived: 1, rolled: 1 });
    for (const id of [f1, f2, stale, day]) expect(n?.ids).toContain(id);

    // Every changed entry has a revision (holding the state before the change);
    // reverting each to it restores the fixture.
    for (const id of [f1, f2, stale, day]) {
      const hist = memories.history(id, priv);
      expect(hist.length, id).toBeGreaterThanOrEqual(1);
      expect(hist[0]?.reason, id).toContain('weekly consolidation');
      unwrap(memories.revert(id, hist[0]?.rev ?? 1, priv, t, { reason: 'test revert' }));
    }
    const after = memories
      .list(priv)
      .filter((m) => m.kind !== 'episode')
      .map((m) => ({ id: m.id, content: m.content, status: m.status }))
      .sort(byId);
    expect(after).toEqual(before);
  });
});

describe('weekly merge_mode: propose (default)', () => {
  it('lists candidate pairs with similarity instead of merging; the owner applies or rejects; rejected pairs never return', async () => {
    const clock = createFakeClock('2026-12-10T10:00:00Z');
    const db = openDatabase(':memory:');
    unwrap(migrate(db, { clock }));
    const ids = createIdGenerator({ clock });
    const memories = createMemoryRepository(db, { clock, ids });
    const proposals = createMergeProposalRepository(db, { clock, ids });
    const priv = privateTo(OWNER);
    const t = createTaint(priv);
    const w = (content: string) =>
      unwrap(memories.write({ kind: 'person_fact', content, personId: OWNER }, t)).id;
    const a = w('Works as a lead developer.\nStarts work at 7:30.');
    const b = w('Works as a lead developer!\nStarts work at 7:30.\nLikes GTA VI.');
    const c = w('Plays the guitar on Sundays.');
    const d = w('Plays the guitar on Sundays!');
    const notices: WeeklyNotice[] = [];
    const weekly = createWeekly({
      memories,
      proposals,
      compartments: () => COMPARTMENTS,
      clock,
      logger: createNullLogger(),
      notify: (n) => notices.push(n),
    });
    await weekly.run();
    expect(memories.get(b, priv)?.status).toBe('open');
    const open = proposals.list('open');
    expect(open.map((p) => [p.targetId, p.sourceId])).toEqual([
      [a, b],
      [c, d],
    ]);
    expect(notices).toContainEqual({
      type: 'merge_proposed',
      proposal: open[0]?.id,
      kind: 'person_fact',
      ids: [a, b],
      similarity: open[0]?.similarity,
    });
    expect(open[0]?.similarity).toBeGreaterThanOrEqual(0.85);
    expect(notices.at(-1)).toMatchObject({ type: 'weekly', merged: 0, proposed: 2 });

    const applied = applyMergeProposal({ memories, proposals }, open[0]?.id ?? '');
    expect(applied.ok).toBe(true);
    expect(memories.get(a, priv)?.content.split('\n')).toEqual([
      'Works as a lead developer.',
      'Starts work at 7:30.',
      'Likes GTA VI.',
    ]);
    expect(memories.get(b, priv)).toMatchObject({ status: 'archived', mergedInto: a });
    expect(applyMergeProposal({ memories, proposals }, open[0]?.id ?? '').ok).toBe(false);

    proposals.decide(open[1]?.id ?? '', 'rejected');
    notices.length = 0;
    await weekly.run();
    expect(proposals.list('open')).toEqual([]);
    expect(notices.filter((n) => n.type === 'merge_proposed')).toEqual([]);
  });
});
