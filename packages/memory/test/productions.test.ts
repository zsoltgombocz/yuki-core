import { createFakeClock, createIdGenerator, unwrap } from '@yuki/kernel';
import { describe, expect, it } from 'vitest';
import {
  createProductionRepository,
  migrate,
  openDatabase,
  type ScriptPackage,
} from '../src/index.js';

const PKG: ScriptPackage = {
  workingTitle: 'Tide pools',
  format: 'Field notes',
  coreIdea: 'x',
  takeaway: 'y',
  lines: [{ text: 'Anemones sting.', mark: 'fact', sources: ['S1'] }],
  scenes: [],
  onScreenText: [],
  captions: '',
  sources: [],
  reviewNotes: '',
};

function setup() {
  const clock = createFakeClock('2026-12-21T10:00:00.000Z');
  const db = openDatabase(':memory:');
  unwrap(migrate(db, { clock }));
  return {
    db,
    clock,
    repo: createProductionRepository(db, { clock, ids: createIdGenerator({ clock }) }),
  };
}

describe('productions', () => {
  it('one live production per project; a rejected one makes room for a new one', () => {
    const { repo } = setup();
    const a = unwrap(
      repo.create({ projectId: 'N1', title: 'Tide pools', pitch: 'p', origin: { node: 'N1' } }),
    );
    expect(a.state).toBe('idea_accepted');
    expect(repo.create({ projectId: 'N1', title: 't', pitch: 'p', origin: {} })).toMatchObject({
      ok: false,
      error: { code: 'already_exists' },
    });
    unwrap(repo.move(a.id, 'rejected', { actor: 'owner' }));
    expect(repo.create({ projectId: 'N1', title: 't', pitch: 'p', origin: {} }).ok).toBe(true);
  });

  it('only listed moves: no skipping the fact check or the review; retries stay in place', () => {
    const { repo } = setup();
    const p = unwrap(repo.create({ projectId: 'N1', title: 't', pitch: 'p', origin: {} }));
    expect(repo.move(p.id, 'script_review', { actor: 'yuki' })).toMatchObject({
      error: { code: 'bad_move' },
    });
    unwrap(repo.move(p.id, 'researching', { actor: 'system' }));
    unwrap(
      repo.move(p.id, 'researching', { actor: 'system', reason: 'retry' }, { selfRevisions: 1 }),
    );
    expect(repo.get(p.id)?.selfRevisions).toBe(1);
    expect(repo.move(p.id, 'scripting', { actor: 'yuki', expect: 'fact_check' })).toMatchObject({
      error: { code: 'stale_state' },
    });
    unwrap(repo.move(p.id, 'scripting', { actor: 'yuki' }));
    expect(repo.move(p.id, 'producing', { actor: 'owner' })).toMatchObject({
      error: { code: 'bad_move' },
    });
    expect(repo.events(p.id).map((e) => `${e.actor}:${e.to}`)).toEqual([
      'owner:idea_accepted',
      'system:researching',
      'system:researching',
      'yuki:scripting',
    ]);
  });

  it('revisions are numbered and keep their checks; cost sums the runs its events name', () => {
    const { repo, db } = setup();
    const p = unwrap(repo.create({ projectId: 'N1', title: 't', pitch: 'p', origin: {} }));
    expect(repo.addRevision(p.id, PKG, 'R1')).toBe(1);
    expect(repo.addRevision(p.id, { ...PKG, workingTitle: 'v2' }, 'R2')).toBe(2);
    repo.setChecks(
      p.id,
      2,
      { lines: [{ line: 0, verdict: 'weak', reason: 'loose' }] },
      { ok: true, hits: [], unchecked: false },
    );
    unwrap(repo.move(p.id, 'researching', { actor: 'system', runId: 'R0' }));
    expect(
      repo
        .revisions(p.id)
        .map((r) => [r.revision, r.package.workingTitle, r.check?.lines[0]?.verdict ?? null]),
    ).toEqual([
      [1, 'Tide pools', null],
      [2, 'v2', 'weak'],
    ]);
    expect(repo.get(p.id)?.format).toBe('Field notes');
    expect(repo.recentFormats(30)).toEqual(['Field notes']);
    const ins = db.prepare(
      "INSERT INTO llm_calls (id, run_id, role, model, purpose, cost_usd, outcome, ts, ts_ms) VALUES (?, ?, 'chat', 'm', 'x', ?, 'ok', '2026-12-21T10:00:00Z', 0)",
    );
    ins.run('c0', 'R0', 0.1);
    ins.run('c1', 'R1', 0.2);
    ins.run('c2', 'R2', 0.3);
    ins.run('c3', 'OTHER', 5);
    expect(repo.costUsd(p.id)).toBeCloseTo(0.6, 5);
  });
});
