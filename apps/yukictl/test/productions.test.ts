import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { createProductionRepository, migrate, openDatabase } from '@yuki/memory';
import { describe, expect, it } from 'vitest';
import { reviewProduction } from '../src/productions.js';

function inReview() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  const repo = createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) });
  const p = unwrap(repo.create({ projectId: 'N1', title: 't', pitch: 'p', origin: {} }));
  for (const s of ['researching', 'scripting'] as const)
    unwrap(repo.move(p.id, s, { actor: 'system' }));
  repo.addRevision(
    p.id,
    {
      workingTitle: 't',
      format: '',
      coreIdea: '',
      takeaway: '',
      lines: [{ text: 'Hi.', mark: 'joke', sources: [] }],
      scenes: [],
      onScreenText: [],
      captions: '',
      sources: [],
      reviewNotes: '',
    },
    undefined,
  );
  for (const s of ['fact_check', 'script_review'] as const)
    unwrap(repo.move(p.id, s, { actor: 'system' }));
  return { db, clock, repo, id: p.id };
}

describe('yukictl productions review', () => {
  it('approve freezes the revision in review', () => {
    const t = inReview();
    expect(reviewProduction(t.db, t.clock, t.id, 'approve', undefined)).toEqual({
      ok: true,
      id: t.id,
      decision: 'approve',
      state: 'producing',
    });
    expect(t.repo.get(t.id)?.approvedRevision).toBe(1);
    expect(reviewProduction(t.db, t.clock, t.id, 'approve', undefined)).toMatchObject({
      code: 'bad_state',
    });
    expect(t.repo.events(t.id).at(-1)).toMatchObject({ actor: 'owner', to: 'producing' });
  });

  it('changes needs a note and sends it back to her with it; reject ends it', () => {
    const t = inReview();
    expect(reviewProduction(t.db, t.clock, t.id, 'changes', '  ')).toMatchObject({
      code: 'note_required',
    });
    expect(reviewProduction(t.db, t.clock, t.id, 'changes', 'Shorter hook, please.')).toMatchObject(
      {
        ok: true,
        state: 'revising',
      },
    );
    expect(t.repo.get(t.id)?.note).toBe('Shorter hook, please.');
    expect(reviewProduction(t.db, t.clock, t.id, 'reject', 'not for now')).toMatchObject({
      state: 'rejected',
    });
    expect(reviewProduction(t.db, t.clock, 'NOPE', 'reject', undefined)).toMatchObject({
      code: 'unknown_production',
    });
  });
});
