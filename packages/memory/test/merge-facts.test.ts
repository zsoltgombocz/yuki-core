import { unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  PUBLIC,
  createTaint,
  duplicateOf,
  privateTo,
  splitStatements,
  unionStatements,
} from '../src/index.js';
import { MORGAN, setupDb } from './helpers.js';

const z = privateTo(MORGAN);
const taint = () => createTaint(z);

const FACTS_A = [
  '- Has a cat called Mici.',
  '- Works as a nurse at the Szent János hospital.',
  '- Born in 1990.',
  '- Likes green tea.',
].join('\n');
const FACTS_B = [
  '- has a cat called Mici',
  '- Born in 1991.',
  "- Doesn't like green tea anymore.",
  '- Plays the violin on weekends.',
  '- Works as a nurse at the Szent Janos hospital.',
].join('\n');

describe('statements', () => {
  it('splits bullets, lines and sentences', () => {
    expect(splitStatements('- One. Two!\n* Three\n1) Four')).toEqual([
      'One.',
      'Two!',
      'Three',
      'Four',
    ]);
  });

  it('exact and near-exact duplicates only; numbers and negations keep statements distinct', () => {
    expect(duplicateOf('Has a cat called Mici.', 'has a cat called Mici')?.reason).toBe('exact');
    expect(
      duplicateOf(
        'Works as a nurse at the Szent János hospital.',
        'Works as a nurse at the Szent Janos hospital.',
      )?.reason,
    ).toBe('near_exact');
    expect(duplicateOf('Born in 1990.', 'Born in 1991.')).toBeUndefined();
    expect(duplicateOf('Likes green tea.', "Doesn't like green tea anymore.")).toBeUndefined();
    expect(duplicateOf('Szereti a zöld teát.', 'Nem szereti a zöld teát.')).toBeUndefined();
    expect(duplicateOf('Has a cat called Mici.', 'Has a dog called Mici.')).toBeUndefined();
  });

  it('the union of two overlapping fact sets keeps every distinct fact', () => {
    const u = unionStatements([FACTS_A, FACTS_B]);
    expect(u.statements).toEqual([
      'Has a cat called Mici.',
      'Works as a nurse at the Szent János hospital.',
      'Born in 1990.',
      'Likes green tea.',
      'Born in 1991.',
      "Doesn't like green tea anymore.",
      'Plays the violin on weekends.',
    ]);
    expect(u.dropped.map((d) => [d.statement, d.reason])).toEqual([
      ['has a cat called Mici', 'exact'],
      ['Works as a nurse at the Szent Janos hospital.', 'near_exact'],
    ]);
  });
});

describe('merging person facts', () => {
  function twoFactSets() {
    const s = setupDb();
    const a = unwrap(
      s.memories.write({ kind: 'person_fact', personId: MORGAN, content: FACTS_A }, taint()),
    ).id;
    const b = unwrap(
      s.memories.write({ kind: 'person_fact', personId: MORGAN, content: FACTS_B }, taint()),
    ).id;
    return { ...s, a, b };
  }

  it('a merge of two overlapping fact sets keeps all distinct facts and records the dropped duplicates', () => {
    const s = twoFactSets();
    const union = unionStatements([FACTS_A, FACTS_B])
      .statements.map((x) => `- ${x}`)
      .join('\n');
    const merged = unwrap(
      s.memories.merge(s.a, [s.b], { content: union }, z, taint(), {
        runId: 'weekly',
        reason: 'weekly consolidation',
      }),
    );
    for (const fact of [
      'Mici',
      'nurse',
      '1990',
      '1991',
      'Likes green tea',
      "Doesn't like green tea",
      'violin',
    ])
      expect(merged.content).toContain(fact);
    expect(s.memories.get(s.b, z)).toMatchObject({ status: 'archived', mergedInto: s.a });
    const rev = s.memories.history(s.a, z).at(-1);
    expect(rev?.changedByRunId).toBe('weekly');
    expect(rev?.reason).toContain('weekly consolidation · kept 7 distinct statement(s)');
    expect(rev?.reason).toContain('"has a cat called Mici" = "Has a cat called Mici." (exact 1)');
    expect(rev?.reason).toContain(
      '"Works as a nurse at the Szent Janos hospital." = "Works as a nurse at the Szent János hospital." (near_exact',
    );
  });

  it('a merge that would lose a distinct fact is refused and changes nothing', () => {
    const s = twoFactSets();
    const lossy = [
      '- Has a cat called Mici.',
      '- Works as a nurse at the Szent János hospital.',
      '- Born in 1990.',
      '- Likes green tea.',
      '- Plays the violin on weekends.',
    ].join('\n');
    const r = s.memories.merge(s.a, [s.b], { content: lossy }, z, taint());
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe('merge_loses_facts');
    expect(!r.ok && r.error.message).toContain('2 distinct statement(s)');
    expect(s.memories.get(s.a, z)?.content).toBe(FACTS_A);
    expect(s.memories.get(s.b, z)?.status).toBe('open');
    expect(s.memories.history(s.a, z)).toEqual([]);
    // Archiving a source into an unchanged target would lose its facts too.
    expect(s.memories.merge(s.a, [s.b], {}, z, taint()).ok).toBe(false);
  });

  it('threads follow the same rule; other kinds (notes) are summarized freely', () => {
    const s = setupDb();
    const t1 = unwrap(
      s.memories.write(
        { kind: 'thread', personId: MORGAN, content: 'Exam on Friday. Nervous about anatomy.' },
        taint(),
      ),
    ).id;
    const t2 = unwrap(
      s.memories.write({ kind: 'thread', personId: MORGAN, content: 'Exam on Friday.' }, taint()),
    ).id;
    expect(s.memories.merge(t1, [t2], { content: 'Exam on Friday.' }, z, taint()).ok).toBe(false);
    expect(s.memories.merge(t1, [t2], {}, z, taint()).ok).toBe(true);
  });
});

describe('lessons are deduplicated near-verbatim, never rewritten', () => {
  const L1 = 'Check sources before stating news about JWST.\nAsk before giving advice.';
  const L2 =
    'Check sources before stating news about JWST\nPeople like short answers in the morning.';

  it('a lesson merge keeps every distinct lesson; a lossy summary is refused', () => {
    const s = setupDb();
    const pub = () => createTaint(PUBLIC);
    const a = unwrap(s.memories.write({ kind: 'lesson', content: L1 }, pub())).id;
    const b = unwrap(s.memories.write({ kind: 'lesson', content: L2 }, pub())).id;
    const summary = 'Be careful with news and advice.';
    const lossy = s.memories.merge(a, [b], { content: summary }, PUBLIC, pub());
    expect(!lossy.ok && lossy.error.code).toBe('merge_loses_facts');
    const union = unionStatements([L1, L2]).statements.join('\n');
    const m = unwrap(s.memories.merge(a, [b], { content: union }, PUBLIC, pub()));
    expect(splitStatements(m.content)).toHaveLength(3);
    expect(s.memories.history(a, PUBLIC).at(-1)?.reason).toContain('(exact 1)');
  });

  it('an update may add to or deduplicate a lesson, never rewrite it', () => {
    const s = setupDb();
    const pub = () => createTaint(PUBLIC);
    const id = unwrap(s.memories.write({ kind: 'lesson', content: L1 }, pub())).id;
    const r = s.memories.update(id, { content: 'Be careful.' }, PUBLIC, pub());
    expect(!r.ok && r.error.code).toBe('rewrite_loses_lessons');
    expect(s.memories.get(id, PUBLIC)?.content).toBe(L1);
    unwrap(s.memories.update(id, { content: `${L1}\nSleep matters.` }, PUBLIC, pub()));
    unwrap(
      s.memories.update(
        id,
        {
          content:
            'Check sources before stating news about JWST.\nAsk before giving advice\nSleep matters.',
        },
        PUBLIC,
        pub(),
      ),
    );
    // Status changes (archive, forget) are not rewrites.
    unwrap(s.memories.update(id, { status: 'archived' }, PUBLIC, pub()));
  });

  it('journal lessons and how_i_changed follow the rule; recent_days, notes and episodes are summarized freely', () => {
    const s = setupDb();
    const pub = () => createTaint(PUBLIC);
    const w = (
      kind: 'journal' | 'note' | 'episode',
      section?: 'lessons' | 'how_i_changed' | 'recent_days',
    ) =>
      unwrap(
        s.memories.write(
          { kind, ...(section ? { section } : {}), content: 'First thing. Second thing.' },
          pub(),
        ),
      ).id;
    for (const sec of ['lessons', 'how_i_changed'] as const) {
      const id = w('journal', sec);
      expect(s.memories.update(id, { content: 'One thing.' }, PUBLIC, pub()).ok).toBe(false);
      expect(
        s.memories.merge(id, [w('journal', sec)], { content: 'One thing.' }, PUBLIC, pub()).ok,
      ).toBe(false);
    }
    const rd = w('journal', 'recent_days');
    expect(s.memories.update(rd, { content: 'Summary.' }, PUBLIC, pub()).ok).toBe(true);
    expect(
      s.memories.merge(w('note'), [w('note')], { content: 'Summary.' }, PUBLIC, pub()).ok,
    ).toBe(true);
    expect(
      s.memories.merge(w('episode'), [w('episode')], { content: 'Summary.' }, PUBLIC, pub()).ok,
    ).toBe(true);
  });
});
