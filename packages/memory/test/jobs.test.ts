import { describe, expect, it } from 'vitest';
import { createJobRepository } from '../src/index.js';
import { setupDb } from './helpers.js';

describe('jobs', () => {
  it('keeps state and run info independently', () => {
    const { db, clock } = setupDb();
    const jobs = createJobRepository(db, { clock });
    expect(jobs.get('heartbeat')).toBeUndefined();
    jobs.saveState('heartbeat', { n: 1 });
    jobs.recordRun('heartbeat', 'ok');
    jobs.saveState('heartbeat', { n: 2 });
    expect(jobs.get('heartbeat')).toEqual({
      name: 'heartbeat',
      lastRunAt: clock.now().toISOString(),
      lastOutcome: 'ok',
      state: { n: 2 },
    });
    jobs.recordRun('nightly', 'failed');
    expect(jobs.list().map((j) => [j.name, j.state])).toEqual([
      ['heartbeat', { n: 2 }],
      ['nightly', {}],
    ]);
  });
});
