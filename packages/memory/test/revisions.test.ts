import { unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import { PUBLIC, PURGED_TEXT, createTaint, privateTo } from '../src/index.js';
import { TAYLOR, MORGAN, setupDb } from './helpers.js';

const pub = () => createTaint(PUBLIC);

describe('memory revisions', () => {
  it('writes the previous state before every update, in order', () => {
    const { memories } = setupDb();
    const { id } = unwrap(memories.write({ kind: 'note', content: 'v1' }, pub()));
    unwrap(memories.update(id, { content: 'v2' }, PUBLIC, pub(), { runId: 'run1', reason: 'fix' }));
    unwrap(memories.update(id, { status: 'archived' }, PUBLIC, pub()));
    const h = memories.history(id, PUBLIC);
    expect(h.map((r) => [r.rev, r.content, r.status, r.changedByRunId, r.reason])).toEqual([
      [1, 'v1', 'open', 'run1', 'fix'],
      [2, 'v2', 'open', null, null],
    ]);
    expect(memories.get(id, PUBLIC)?.status).toBe('archived');
  });

  it('a revert restores an earlier state and is itself a revision', () => {
    const { memories } = setupDb();
    const { id } = unwrap(memories.write({ kind: 'note', content: 'right' }, pub()));
    unwrap(memories.update(id, { content: 'wrong' }, PUBLIC, pub()));
    const r = unwrap(memories.revert(id, 1, PUBLIC, pub()));
    expect(r.content).toBe('right');
    const h = memories.history(id, PUBLIC);
    expect(h.map((x) => x.content)).toEqual(['right', 'wrong']);
    expect(h[1]?.reason).toBe('revert to rev 1');
    // and the revert can be reverted
    expect(unwrap(memories.revert(id, 2, PUBLIC, pub())).content).toBe('wrong');
  });

  it('a lesson is never reverted to a content that drops one of its statements', () => {
    const { memories } = setupDb();
    const { id } = unwrap(
      memories.write({ kind: 'lesson', content: 'Short replies land better.' }, pub()),
    );
    unwrap(
      memories.update(
        id,
        { content: 'Short replies land better.\nAsk before teasing about work.' },
        PUBLIC,
        pub(),
      ),
    );
    const r = memories.revert(id, 1, PUBLIC, pub());
    expect(r.ok ? '' : r.error.code).toBe('rewrite_loses_lessons');
    expect(memories.get(id, PUBLIC)?.content).toContain('Ask before teasing');
  });

  it('a revert never loosens the label', () => {
    const { memories } = setupDb();
    const { id } = unwrap(memories.write({ kind: 'thread', content: 'public' }, pub()));
    unwrap(
      memories.update(id, { content: 'private detail' }, PUBLIC, createTaint(privateTo(MORGAN))),
    );
    const r = unwrap(memories.revert(id, 1, privateTo(MORGAN), pub()));
    expect(r.visibility).toEqual(privateTo(MORGAN));
    expect(memories.get(id, PUBLIC)).toBeUndefined();
  });

  it('history is audience-scoped', () => {
    const { memories } = setupDb();
    const { id } = unwrap(memories.write({ kind: 'thread', content: 'a' }, pub()));
    unwrap(memories.update(id, { content: 'b' }, PUBLIC, createTaint(privateTo(MORGAN))));
    unwrap(memories.update(id, { content: 'c' }, privateTo(MORGAN), pub()));
    expect(memories.history(id, PUBLIC)).toEqual([]);
    expect(memories.history(id, privateTo(TAYLOR))).toEqual([]);
    expect(memories.history(id, privateTo(MORGAN)).map((r) => r.content)).toEqual(['a', 'b']);
  });

  it('a merge archives the sources with a reference and deletes nothing', () => {
    const { memories, db } = setupDb();
    const a = unwrap(memories.write({ kind: 'note', content: 'JWST saw a moon' }, pub())).id;
    const b = unwrap(memories.write({ kind: 'note', content: 'JWST found an exomoon' }, pub())).id;
    const merged = unwrap(
      memories.merge(a, [b], { content: 'JWST found an exomoon candidate' }, PUBLIC, pub(), {
        runId: 'weekly',
      }),
    );
    expect(merged.content).toBe('JWST found an exomoon candidate');
    const src = memories.get(b, PUBLIC);
    expect(src).toMatchObject({
      status: 'archived',
      mergedInto: a,
      content: 'JWST found an exomoon',
    });
    expect(memories.history(a, PUBLIC).map((r) => r.content)).toEqual(['JWST saw a moon']);
    expect(memories.history(b, PUBLIC).map((r) => r.status)).toEqual(['open']);
    expect(db.prepare("SELECT count(*) AS n FROM memories WHERE status = 'deleted'").get()).toEqual(
      { n: 0 },
    );
    // reverting the source brings it back and clears the reference
    expect(unwrap(memories.revert(b, 1, PUBLIC, pub()))).toMatchObject({
      status: 'open',
      mergedInto: null,
    });
  });

  it('a merge takes the strictest label of everything it absorbs', () => {
    const { memories } = setupDb();
    const a = unwrap(memories.write({ kind: 'person_fact', content: 'x' }, pub())).id;
    const b = unwrap(
      memories.write({ kind: 'person_fact', content: 'y' }, createTaint(privateTo(MORGAN))),
    ).id;
    // Both statements kept: person_fact merges are a union.
    const m = unwrap(memories.merge(a, [b], { content: 'x\ny' }, privateTo(MORGAN), pub()));
    expect(m.visibility).toEqual(privateTo(MORGAN));
    expect(memories.merge(a, [a], {}, privateTo(MORGAN), pub()).ok).toBe(false);
  });

  it('a soft delete keeps a revision', () => {
    const { memories } = setupDb();
    const { id } = unwrap(memories.write({ kind: 'note', content: 'gone' }, pub()));
    expect(memories.softDelete(id, { reason: 'owner' })).toBe(true);
    expect(memories.softDelete(id)).toBe(false);
    expect(memories.get(id, PUBLIC)).toBeUndefined();
  });
});

describe('forget', () => {
  function seed() {
    const s = setupDb();
    const own = unwrap(
      s.memories.write(
        { kind: 'person_fact', personId: TAYLOR, content: 'Taylor works night shifts' },
        createTaint(privateTo(TAYLOR)),
      ),
    ).id;
    const other = unwrap(
      s.memories.write(
        { kind: 'person_fact', personId: MORGAN, content: 'Morgan works on night shifts too' },
        createTaint(privateTo(MORGAN)),
      ),
    ).id;
    const note = unwrap(
      s.memories.write({ kind: 'note', content: 'night shifts and sleep' }, pub()),
    ).id;
    return { ...s, own, other, note };
  }

  it('a person can only reach entries about themselves', () => {
    const s = seed();
    const byQuery = s.memories.forgetCandidates({
      requester: TAYLOR,
      isOwner: false,
      query: 'night shifts',
    });
    expect(byQuery.map((c) => c.id)).toEqual([s.own]);
    const byIds = s.memories.forgetCandidates({
      requester: TAYLOR,
      isOwner: false,
      ids: [s.own, s.other, s.note],
    });
    expect(byIds.map((c) => c.id)).toEqual([s.own]);
  });

  it('the owner can reach anything, within the limit', () => {
    const s = seed();
    const all = s.memories.forgetCandidates({
      requester: MORGAN,
      isOwner: true,
      query: 'night shifts',
    });
    expect(new Set(all.map((c) => c.id))).toEqual(new Set([s.own, s.other, s.note]));
    expect(
      s.memories.forgetCandidates({ requester: MORGAN, isOwner: true, query: 'night', limit: 1 }),
    ).toHaveLength(1);
    expect(s.memories.forgetCandidates({ requester: MORGAN, isOwner: true })).toEqual([]);
  });

  it('purge overwrites content and every revision and hides the entry everywhere', () => {
    const s = seed();
    unwrap(
      s.memories.update(
        s.own,
        { content: 'Taylor works night shifts at the hospital' },
        privateTo(TAYLOR),
        pub(),
      ),
    );
    expect(s.memories.purge([s.own, s.own, 'nope'])).toEqual([s.own]);
    expect(s.memories.purge([s.own])).toEqual([]);
    expect(s.memories.get(s.own, privateTo(TAYLOR))).toBeUndefined();
    expect(s.memories.search(privateTo(TAYLOR), 'hospital')).toEqual([]);
    const dump = JSON.stringify([
      s.db.prepare('SELECT * FROM memories WHERE id = ?').all(s.own),
      s.db.prepare('SELECT * FROM memory_revisions WHERE memory_id = ?').all(s.own),
      s.db.prepare("SELECT * FROM memories_fts WHERE memories_fts MATCH 'hospital'").all(),
    ]);
    expect(dump).not.toContain('night');
    expect(dump).not.toContain('hospital');
    expect(dump).toContain(PURGED_TEXT);
  });
});
